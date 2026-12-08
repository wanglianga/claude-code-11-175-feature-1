// 共享服务交接 S41 端到端验证 + 两端布局度量（Playwright + 预装 Chromium）。
// 运行：NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node tests/handover-checks.mjs
//   或 bash tests/run.sh（主套件 + 本套件依次执行）。
// 产物：
//   records/handover-metrics.json   两端回复入口位置 / 同时可读内容 / 滚动距离 / CLS / 断言汇总
//   records/handover-report.md      中文度量与验证报告
//   records/handover/               实际回复、到箱记录、最终案件快照（JSON + TXT）
//   records/har/ho-*.har、records/handover/shots/*.png
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  ({ chromium } = require("/opt/node-22/lib/node_modules/playwright"));
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const RECORDS = path.join(ROOT, "records");
const HO_DIR = path.join(RECORDS, "handover");
const SHOT_DIR = path.join(HO_DIR, "shots");
const HAR_DIR = path.join(RECORDS, "har");
for (const d of [RECORDS, HO_DIR, SHOT_DIR, HAR_DIR]) {
  if (!existsSync(d)) await mkdir(d, { recursive: true });
}

const CLS_LIMIT = 0.01;
const JIA_DRAFT_MARKER = "甲未发旧稿";
const YI_CONFIRMED_BODY =
  "乙确认并发出：S41 补寄清单已受理，新箱编号 SVC-41-NEW-07 为唯一查询编号；" +
  "客户交接中补充的 3 张发票联将与 12 项物料清单一并补寄。本正文由客服乙接班后逐条确认，未采用甲的未发旧稿原文。";

const results = [];
const metricRuns = {};

function check(name, cond, detail = "") {
  results.push({ name, pass: Boolean(cond), detail: String(detail) });
  console.log(`[${cond ? "PASS" : "FAIL"}] ${name}${detail ? " — " + detail : ""}`);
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

async function resetState(base) {
  const r = await fetch(base + "/api/reset", { method: "POST" });
  if (!r.ok) throw new Error("reset failed " + r.status);
}

async function apiJson(base, p, options) {
  const r = await fetch(base + p, options);
  let body = null;
  try { body = await r.json(); } catch { /* ignore */ }
  return { status: r.status, body };
}

// 每个度量/流程场景一个全新上下文（空缓存冷开），并注入 CLS 采集器。
async function withHoContext(browser, name, viewport, fn, { mobile = false } = {}) {
  const harPath = path.join(HAR_DIR, `ho-${name}.har`);
  const context = await browser.newContext({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    recordHar: { path: harPath, content: "embed" },
    acceptDownloads: true,
  });
  await context.addInitScript(() => {
    window.__layoutShifts = [];
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__layoutShifts.push({ value: e.value, hadRecentInput: e.hadRecentInput });
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch { /* 旧内核无此 API 时交由 getEntriesByType 兜底 */ }
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
  try {
    await fn({ context, page, consoleErrors });
  } catch (err) {
    // 单场景异常不阻断后续场景与报告落盘；以失败断言呈现。
    check(`${name} 场景执行未中断`, false, (err?.message || String(err)).slice(0, 300));
  } finally {
    await context.close();
  }
  return consoleErrors;
}

// ---- 布局度量原语 ----
const BLOCKS = [
  ["material-original", "[data-testid='ho-material-original']", "① 原请求：补寄清单"],
  ["material-latest", "[data-testid='ho-material-latest']", "② 最新回复：新箱编号"],
  ["material-handover", "[data-testid='ho-material-handover']", "③ 交接说明：继续同一案件"],
  ["profile", "[data-testid='ho-profile']", "客户资料面板"],
  ["profile-ready", "[data-testid='ho-profile-ready']", "客户资料正文"],
  ["reply-entry", "[data-testid='ho-reply-entry']", "回复入口卡片"],
  ["send", "#ho-send", "发送正式答复按钮"],
  ["takeover", "#ho-takeover", "接班按钮"],
];

async function snapshotLayout(page) {
  return page.evaluate((blocks) => {
    const rectOf = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100,
        width: Math.round(r.width * 100) / 100, height: Math.round(r.height * 100) / 100,
        top: Math.round(r.top * 100) / 100, bottom: Math.round(r.bottom * 100) / 100,
      };
    };
    return {
      scrollY: Math.round(window.scrollY),
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      blocks: blocks.map(([id, sel, label]) => {
        const rect = rectOf(sel);
        return {
          id, label, selector: sel, rect,
          inViewport: rect ? rect.bottom > 0 && rect.top < window.innerHeight : false,
          rendered: Boolean(rect && rect.width > 0 && rect.height > 0),
        };
      }),
    };
  }, BLOCKS);
}

async function readCls(page) {
  // 此 Chromium 不通过 performance.getEntriesByType('layout-shift') 暴露条目，
  // 以 addInitScript 注入的 PerformanceObserver 采集为准（含 buffered 早期条目）。
  return page.evaluate(() => {
    const entries = (window.__layoutShifts || []).map((e) => ({
      value: e.value, hadRecentInput: Boolean(e.hadRecentInput),
    }));
    const fresh = entries.filter((e) => !e.hadRecentInput);
    const round6 = (n) => Math.round(n * 1e6) / 1e6;
    return {
      cls: round6(fresh.reduce((s, e) => s + e.value, 0)),
      clsAll: round6(entries.reduce((s, e) => s + e.value, 0)),
      shifts: fresh.map((e) => ({ value: round6(e.value) })),
      shiftsAll: entries.map((e) => ({ value: round6(e.value), hadRecentInput: e.hadRecentInput })),
      allCount: entries.length,
    };
  });
}

async function measureReadingPath(page) {
  const selectors = [
    ["原请求：补寄清单", "[data-testid='ho-material-original']"],
    ["最新回复：新箱编号", "[data-testid='ho-material-latest']"],
    ["交接说明：继续同一案件", "[data-testid='ho-material-handover']"],
    ["客户资料", "[data-testid='ho-profile-ready']"],
    ["回复入口", "[data-testid='ho-reply-entry']"],
  ];
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  const path = [];
  let prevY = 0;
  let accumulated = 0;
  for (const [label, sel] of selectors) {
    const y = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (el) el.scrollIntoView({ block: "start" });
      return Math.round(window.scrollY);
    }, sel);
    await page.waitForTimeout(90);
    accumulated += Math.abs(y - prevY);
    prevY = y;
    const box = await page.locator(sel).boundingBox();
    path.push({ label, selector: sel, scrollY: y, viewportTopAfterScroll: box ? Math.round(box.y) : null });
  }
  const geometry = await page.evaluate((sels) => {
    let maxBottomDoc = 0;
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      maxBottomDoc = Math.max(maxBottomDoc, r.bottom + window.scrollY);
    }
    return {
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      readAllScrollDistancePx: Math.max(0, Math.round(maxBottomDoc - window.innerHeight)),
      maxScrollablePx: Math.round(document.documentElement.scrollHeight - window.innerHeight),
    };
  }, selectors.map(([, s]) => s));
  return { path, accumulatedScrollDeltaPx: accumulated, ...geometry };
}

function positionOf(snapshot, id) {
  return snapshot.blocks.find((b) => b.id === id)?.rect || null;
}
function readableLabels(snapshot) {
  return snapshot.blocks.filter((b) => b.inViewport && b.rendered).map((b) => b.label);
}

const browser = await chromium.launch({ headless: true });
const { py, url: BASE } = await startServer();
console.log("server:", BASE);

try {
  // ============ H1：390×844 手机冷开 + 晚到客户资料布局度量 ============
  await withHoContext(browser, "h1-mobile-390", { width: 390, height: 844 }, async ({ page, consoleErrors }) => {
    await resetState(BASE);
    await page.goto(BASE + "/?mode=handover&who=B", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='ho-owner']").filter({ hasText: "客服甲" }).waitFor({ timeout: 5000 });
    await page.locator("[data-testid='ho-profile-skeleton']").waitFor({ state: "visible", timeout: 5000 });
    await page.waitForTimeout(260); // 等案件首屏渲染落定，资料仍在 700ms 延迟中
    const before = await snapshotLayout(page);
    const clsBefore = await readCls(page);
    const skeletonCountBefore = await page.locator("[data-testid='ho-profile-skeleton']").count();
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-mobile-before-profile.png") });

    await page.locator("[data-testid='ho-profile-ready']").waitFor({ state: "visible", timeout: 6000 });
    await page.locator("[data-testid='ho-profile-state']").filter({ hasText: "已到达" }).waitFor({ timeout: 3000 });
    await page.waitForTimeout(320);
    const after = await snapshotLayout(page);
    const clsAfter = await readCls(page);
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-mobile-after-profile.png") });
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-mobile-full.png"), fullPage: true });

    const pathMetrics = await measureReadingPath(page);
    await page.evaluate(() => window.scrollTo(0, 0));

    const sendBefore = positionOf(before, "send");
    const sendAfter = positionOf(after, "send");
    const entryBefore = positionOf(before, "reply-entry");
    const entryAfter = positionOf(after, "reply-entry");
    const dySend = sendBefore && sendAfter ? Math.round((sendAfter.y - sendBefore.y) * 100) / 100 : null;
    const dyEntry = entryBefore && entryAfter ? Math.round((entryAfter.y - entryBefore.y) * 100) / 100 : null;

    metricRuns["mobile-390x844"] = {
      viewport: { width: 390, height: 844, mobileEmulation: true },
      profileDelayMsConfigured: 700,
      clSuntilProfileReadable: clsAfter.cls,
      clsAllIncludingRecentInput: clsAfter.clsAll,
      clsLimit: CLS_LIMIT,
      clsShifts: clsAfter.shifts,
      clsPass: clsAfter.cls <= CLS_LIMIT,
      replyEntry: {
        measuredElement: "#ho-send（发送正式答复按钮；回复入口）",
        beforeProfileArrival: sendBefore,
        afterProfileArrival: sendAfter,
        viewportYDeltaPx: dySend,
        stable: dySend === 0,
        replyCard: { before: entryBefore, after: entryAfter, viewportYDeltaPx: dyEntry },
      },
      simultaneouslyReadable: {
        beforeProfileArrival: readableLabels(before),
        afterProfileArrival: readableLabels(after),
      },
      readingDistance: pathMetrics,
      consoleErrors,
    };

    check("手机冷开：三段材料与案件状态首屏已渲染",
      before.blocks.filter((b) => ["material-original", "material-latest", "material-handover"].includes(b.id) && b.rendered).length === 3);
    check("手机：资料到达前显示预留骨架", skeletonCountBefore === 1, `skeletonCount=${skeletonCountBefore}`);
    check("手机：晚到客户资料实际可读（姓名/新箱编号）",
      (await page.locator("[data-testid='ho-profile-ready']").innerText()).includes("林女士") &&
      (await page.locator("[data-testid='ho-profile-ready']").innerText()).includes("SVC-41-NEW-07"));
    check("手机 390×844：资料到达前 CLS 已接近 0", clsBefore.cls <= CLS_LIMIT, `cls=${clsBefore.cls}`);
    check("手机 390×844：到资料可读累计 CLS ≤ 0.01", clsAfter.cls <= CLS_LIMIT, `cls=${clsAfter.cls} shifts=${JSON.stringify(clsAfter.shifts)}`);
    check("手机：资料到达前后回复入口（发送按钮）位置不变", dySend === 0, `before.y=${sendBefore?.y} after.y=${sendAfter?.y} Δ=${dySend}`);
    check("手机：回复入口卡片位置不变", dyEntry === 0, `Δy=${dyEntry}`);
    check("手机：读完三段材料+资料+回复入口需要滚动（距离已记录）",
      pathMetrics.readAllScrollDistancePx > 0 && pathMetrics.path.length === 5,
      `readAll=${pathMetrics.readAllScrollDistancePx}px scrollable=${pathMetrics.maxScrollablePx}px`);
    check("手机：无控制台错误", consoleErrors.length === 0, consoleErrors.join(" | "));
  });

  // ============ H2：1024×844 桌面逐项阅读 + 完整办理流程 ============
  await withHoContext(browser, "h2-desktop-1024", { width: 1024, height: 844 }, async ({ page, consoleErrors }) => {
    await resetState(BASE);
    await page.goto(BASE + "/?mode=handover&who=B", { waitUntil: "domcontentloaded" });
    await page.locator("[data-testid='ho-owner']").filter({ hasText: "客服甲" }).waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);
    const before = await snapshotLayout(page);
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-desktop-before-profile.png") });
    await page.locator("[data-testid='ho-profile-ready']").waitFor({ state: "visible", timeout: 6000 });
    await page.waitForTimeout(300);
    const after = await snapshotLayout(page);
    const clsAfter = await readCls(page);
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-desktop-after-profile.png") });

    const pathMetrics = await measureReadingPath(page);
    metricRuns["desktop-1024x844"] = {
      viewport: { width: 1024, height: 844, mobileEmulation: false },
      profileDelayMsConfigured: 700,
      clSuntilProfileReadable: clsAfter.cls,
      clsAllIncludingRecentInput: clsAfter.clsAll,
      clsLimit: CLS_LIMIT,
      clsShifts: clsAfter.shifts,
      clsPass: clsAfter.cls <= CLS_LIMIT,
      replyEntry: {
        measuredElement: "#ho-send（发送正式答复按钮；右侧办理栏）",
        beforeProfileArrival: positionOf(before, "send"),
        afterProfileArrival: positionOf(after, "send"),
        viewportYDeltaPx: (() => {
          const a = positionOf(before, "send"), b = positionOf(after, "send");
          return a && b ? Math.round((b.y - a.y) * 100) / 100 : null;
        })(),
        replyCard: { before: positionOf(before, "reply-entry"), after: positionOf(after, "reply-entry") },
      },
      simultaneouslyReadable: {
        beforeProfileArrival: readableLabels(before),
        afterProfileArrival: readableLabels(after),
      },
      readingDistance: pathMetrics,
      consoleErrors,
    };

    check("桌面 1024×844：累计 CLS ≤ 0.01", clsAfter.cls <= CLS_LIMIT, `cls=${clsAfter.cls}`);
    const dSend = metricRuns["desktop-1024x844"].replyEntry;
    check("桌面：资料到达前后回复入口位置不变", dSend.viewportYDeltaPx === 0, `Δy=${dSend.viewportYDeltaPx}`);

    // 逐项读完三段必读材料（标题原文可在滚动后实际读到）。
    const expectedTitles = [
      ["[data-testid='ho-material-original']", "原请求：补寄清单"],
      ["[data-testid='ho-material-latest']", "最新回复：新箱编号"],
      ["[data-testid='ho-material-handover']", "交接说明：继续同一案件"],
    ];
    for (const [sel, title] of expectedTitles) {
      await page.locator(sel).scrollIntoViewIfNeeded();
      await page.waitForTimeout(60);
      const text = await page.locator(sel).innerText();
      const inView = await page.locator(sel).evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= window.innerHeight + 2;
      });
      check(`桌面逐项可读：${title}`, text.includes(title) && inView, `inView=${inView}`);
    }

    // —— 在桌面端继续办理：乙写建议 → 客户交接中来信 → 确认接班 → 发送本人确认正文 ——
    await page.locator("[data-testid='ho-suggest-input']").fill("桌面端乙建议：回复确认新箱编号并说明发票联一并补寄。");
    await page.locator("[data-testid='ho-suggest-send']").click();
    await page.locator("[data-testid='ho-banner']").filter({ hasText: "建议已提交" }).waitFor({ timeout: 5000 });
    check("桌面：乙的建议出现在建议区",
      (await page.locator("[data-testid='ho-suggestion'][data-author='B']").count()) >= 1);

    await page.locator("[data-testid='ho-customer-mid']").click();
    await page.locator("[data-testid='ho-banner']").filter({ hasText: "归入同一案件" }).waitFor({ timeout: 5000 });
    const midMsg = page.locator("[data-testid='ho-msg'][data-direction='inbound']").filter({ hasText: "交接期间我再补充" });
    check("桌面：交接中客户来信挂在 S41 时间线", (await midMsg.count()) === 1);

    await page.locator("[data-testid='ho-takeover']").click();
    await page.locator("[data-testid='ho-owner']").filter({ hasText: "客服乙" }).waitFor({ timeout: 5000 });
    await page.locator("[data-testid='ho-banner']").filter({ hasText: "乙已确认接班" }).waitFor({ timeout: 5000 });
    check("桌面：乙确认接班后责任人显示客服乙", (await page.locator("[data-testid='ho-owner']").innerText()).includes("客服乙"));
    check("桌面：接班后接班按钮收起", await page.locator("[data-testid='ho-takeover']").isHidden());

    await page.locator("[data-testid='ho-reply-text']").fill(YI_CONFIRMED_BODY);
    await page.locator("[data-testid='ho-send']").click();
    await page.locator("[data-testid='ho-receipt-card']").waitFor({ timeout: 6000 });
    const receiptText = await page.locator("[data-testid='ho-receipt']").innerText();
    const sentBody = await page.locator("[data-testid='ho-sent-body']").innerText();
    check("桌面：乙发送成功，发件人是服务地址", receiptText.includes("service@example.test") && receiptText.includes("共享服务箱"));
    check("桌面：回执记录经办人为乙（agent-b）", receiptText.includes("客服乙") && receiptText.includes("agent-b@example.test"));
    check("桌面：实际正文只含乙确认的内容（与输入逐字一致）", sentBody.trim() === YI_CONFIRMED_BODY.trim(), `len=${sentBody.length}`);
    check("桌面：乙正文未混入甲的未发旧稿", !receiptText.includes(JIA_DRAFT_MARKER));

    await page.locator("[data-testid='ho-customer-reply']").click();
    await page.locator("[data-testid='ho-banner']").filter({ hasText: "已进入共享服务箱" }).waitFor({ timeout: 5000 });
    await page.screenshot({ path: path.join(SHOT_DIR, "ho-desktop-after-handling.png"), fullPage: true });
    check("桌面：无控制台错误", consoleErrors.length === 0, consoleErrors.join(" | "));
  });

  // ============ H3：双页面——乙交接前被拒；甲旧页交接后发送被拒；乙成功 ============
  await withHoContext(browser, "h3-stale-old-page", { width: 1280, height: 900 }, async ({ context, page: pageB, consoleErrors }) => {
    await resetState(BASE);
    const pageA = await context.newPage();
    const errorsA = [];
    pageA.on("console", (m) => { if (m.type() === "error") errorsA.push(m.text()); });
    pageA.on("pageerror", (e) => errorsA.push("pageerror: " + e.message));

    // 甲的旧页：先打开并停留在交接前快照（版本 v1，owner=A）。
    await pageA.goto(BASE + "/?mode=handover&who=A", { waitUntil: "domcontentloaded" });
    await pageA.locator("[data-testid='ho-owner']").filter({ hasText: "客服甲" }).waitFor({ timeout: 5000 });
    await pageA.waitForTimeout(200);
    const aVersionBefore = await pageA.locator("[data-testid='ho-version']").innerText();

    // 乙的入口（同一服务端、两个独立页面/身份）。
    await pageB.goto(BASE + "/?mode=handover&who=B", { waitUntil: "domcontentloaded" });
    await pageB.locator("[data-testid='ho-owner']").filter({ hasText: "客服甲" }).waitFor({ timeout: 5000 });

    // 1) 交接前乙尝试发送 → UI 点击真实按钮，服务端 403 拒绝。
    await pageB.locator("[data-testid='ho-reply-text']").fill("乙在交接前尝试发送的正文-必须被拒");
    await pageB.locator("[data-testid='ho-send']").click();
    await pageB.locator("#ho-banner.error").waitFor({ timeout: 5000 });
    const bReject = await pageB.locator("[data-testid='ho-banner']").innerText();
    check("交接前乙点发送被拒（403 not-owner）", /403|not-owner|只能由当前责任人/.test(bReject), bReject.replace(/\s+/g, " ").slice(0, 160));
    check("交接前乙被拒后无受理回执", (await pageB.locator("[data-testid='ho-receipt-card']").count()) === 0);

    // 乙写建议 + 客户交接中来信 + 确认接班（乙页面始终跟随最新版本）。
    await pageB.locator("[data-testid='ho-suggest-input']").fill("乙 H3 建议：按新箱编号办理。");
    await pageB.locator("[data-testid='ho-suggest-send']").click();
    await pageB.locator("[data-testid='ho-banner']").filter({ hasText: "建议已提交" }).waitFor({ timeout: 5000 });
    await pageB.locator("[data-testid='ho-customer-mid']").click();
    await pageB.locator("[data-testid='ho-banner']").filter({ hasText: "归入同一案件" }).waitFor({ timeout: 5000 });
    await pageB.locator("[data-testid='ho-takeover']").click();
    await pageB.locator("[data-testid='ho-owner']").filter({ hasText: "客服乙" }).waitFor({ timeout: 5000 });

    // 2) 甲的旧页仍带着 v1 快照，载入自己的未发稿后点发送 → 必须被拒（409/403）。
    await pageA.locator(`[data-testid='ho-draft-card'][data-author='A'] [data-testid='ho-load-draft']`).click();
    await pageA.locator("[data-testid='ho-reply-text']").filter({ hasValue: JIA_DRAFT_MARKER }).waitFor({ timeout: 3000 });
    await pageA.locator("[data-testid='ho-send']").click();
    await pageA.locator("#ho-banner.error").waitFor({ timeout: 5000 });
    const aReject = await pageA.locator("[data-testid='ho-banner']").innerText();
    check("交接后甲旧页点发送被拒（409 stale-version）", /409|stale-version|版本|刷新/.test(aReject), aReject.replace(/\s+/g, " ").slice(0, 180));
    await pageA.evaluate(() => window.scrollTo(0, 0));
    await pageA.waitForTimeout(150);
    await pageA.screenshot({ path: path.join(SHOT_DIR, "ho-h3-pageA-stale-rejected.png") });
    await pageA.locator("#ho-banner.error").screenshot({ path: path.join(SHOT_DIR, "ho-h3-pageA-reject-banner.png") });

    // 旧页拒绝后自动刷新案件快照：责任人变为乙，并显示已交接提示。
    await pageA.locator("[data-testid='ho-owner']").filter({ hasText: "客服乙" }).waitFor({ timeout: 5000 });
    const aBadge = await pageA.locator("[data-testid='ho-perm-badge']").innerText();
    check("甲旧页被拒后刷新出乙为责任人", (await pageA.locator("[data-testid='ho-owner']").innerText()).includes("客服乙") && /交接已完成/.test(aBadge), aBadge);

    // 服务端层面：此时仍没有任何正式答复（两次非法发送均未落库）。
    const caseAfterRejects = await apiJson(BASE, "/api/case/S41?viewer=A");
    check("两次被拒发送均未产生正式回复", caseAfterRejects.body.replies.length === 0, `replies=${caseAfterRejects.body.replies.length}（甲页快照 ${aVersionBefore}）`);

    // 3) 乙在接班后的新页面发送本人确认正文。
    await pageB.locator("[data-testid='ho-reply-text']").fill(YI_CONFIRMED_BODY);
    await pageB.locator("[data-testid='ho-send']").click();
    await pageB.locator("[data-testid='ho-receipt-card']").waitFor({ timeout: 6000 });
    const bReceipt = await pageB.locator("[data-testid='ho-receipt']").innerText();
    const bBody = await pageB.locator("[data-testid='ho-sent-body']").innerText();
    check("H3 乙接班后发送成功且发件人为服务地址", bReceipt.includes("service@example.test"));
    check("H3 回执经办人=乙", bReceipt.includes("客服乙") && bReceipt.includes("agent-b@example.test"));
    check("H3 乙正文逐字等于本人确认内容且不含甲旧稿",
      bBody.trim() === YI_CONFIRMED_BODY.trim() && !bBody.includes(JIA_DRAFT_MARKER));
    await pageB.locator("[data-testid='ho-customer-reply']").click();
    await pageB.locator("[data-testid='ho-banner']").filter({ hasText: "已进入共享服务箱" }).waitFor({ timeout: 5000 });
    await pageB.screenshot({ path: path.join(SHOT_DIR, "ho-h3-pageB-yi-sent.png"), fullPage: true });

    // 服务端终态核对 + 到箱记录。
    const finalCase = (await apiJson(BASE, "/api/case/S41?viewer=B")).body;
    const inbox = (await apiJson(BASE, "/api/service-inbox")).body;
    const reply = finalCase.replies[0];
    check("服务端：案件责任人=乙、版本已推进", finalCase.owner === "B" && finalCase.version >= 5, `owner=${finalCase.owner} v=${finalCase.version}`);
    check("服务端：正式回复 From=service@example.test", reply.from.address === "service@example.test" && reply.from.id === "service");
    check("服务端：回执 handler=B/客服乙/agent-b", reply.handler === "B" && reply.handlerName === "客服乙" && reply.handlerAddress === "agent-b@example.test");
    check("服务端：落库正文只含乙确认内容", reply.text === YI_CONFIRMED_BODY && !reply.text.includes(JIA_DRAFT_MARKER));
    check("服务端：甲的建议与旧稿仍可查阅且未被改写",
      finalCase.suggestions.some((s) => s.author === "A" && s.text.includes("SVC-41-NEW-07")) &&
      finalCase.drafts.some((d) => d.author === "A" && d.text.includes(JIA_DRAFT_MARKER)));
    const followUp = inbox.messages.find((m) => m.kind === "afterReply");
    check("后续客户按实际发件头回复进入服务箱且归属 S41",
      Boolean(followUp) && followUp.caseId === "S41" && followUp.to[0].address === "service@example.test" &&
      followUp.inReplyTo === reply.messageId,
      followUp ? `inReplyTo=${followUp.inReplyTo}` : "missing");
    const mid = inbox.messages.find((m) => m.kind === "duringHandover");
    check("交接过程中的客户来信同在 S41 服务箱", Boolean(mid) && mid.caseId === "S41" && mid.to[0].address === "service@example.test");
    const expectedRejectNoise = (m) =>
      /Failed to load resource: the server responded with a status of (403|409)\b/.test(m);
    const realConsoleErrors = [...consoleErrors, ...errorsA].filter((m) => !expectedRejectNoise(m));
    check("H3 两页面无意外控制台错误（403/409 为预期拒绝的资源日志）",
      realConsoleErrors.length === 0, realConsoleErrors.join(" | "));

    metricRuns["h3-final-state"] = {
      finalOwner: finalCase.owner,
      finalVersion: finalCase.version,
      replies: finalCase.replies.length,
      serviceInboxCount: inbox.messages.length,
      replyMessageId: reply.messageId,
      followUpMessageId: followUp?.id || null,
    };
  });

  // ============ H0/CANONICAL：干净重置后按题面顺序跑标准剧本并交付记录 ============
  let canonical;
  try {
    canonical = await runCanonicalScenario(BASE);
    metricRuns["canonical-delivery"] = canonical;
  } catch (err) {
    check("[canonical] 标准剧本执行", false, (err?.message || String(err)).slice(0, 300));
    metricRuns["canonical-delivery"] = { error: String(err) };
  }

  // ============ 写度量 JSON ============
  const passed = results.filter((r) => r.pass).length;
  const metricsDoc = {
    generatedAt: new Date().toISOString(),
    task: "175-feature-1 共享服务交接 S41",
    requirement: {
      mobileViewport: "390x844 Chromium 冷开至晚到客户资料可读，无近期输入 CLS 累计 ≤ 0.01",
      desktopViewport: "1024x844 可逐项读完原请求/最新回复/交接说明并继续办理",
      rules: [
        "甲已领取 S41；乙有读取与写建议权限；正式答复仅当前责任人可发",
        "交接前乙发送被拒；交接后甲旧页发送被拒（版本/责任人服务端强校验）",
        "交接中客户来信与按发件头后续回复均归同一案件 S41 并进入服务箱",
        "乙实际送出正文只含本人确认内容；发件人=服务地址；回执经办人=乙",
      ],
    },
    clsLimit: CLS_LIMIT,
    checks: results,
    checkTotals: { passed, failed: results.length - passed, total: results.length },
    viewportMetrics: metricRuns,
    deliveryArtifacts: {
      metrics: "records/handover-metrics.json",
      report: "records/handover-report.md",
      actualReplyJson: "records/handover/actual-reply.json",
      actualReplyText: "records/handover/实际回复.txt",
      inboxJson: "records/handover/inbox-records.json",
      inboxText: "records/handover/到箱记录.txt",
      caseFinal: "records/handover/case-final.json",
      screenshots: "records/handover/shots/",
      har: "records/har/ho-*.har",
    },
  };
  await writeFile(path.join(RECORDS, "handover-metrics.json"), JSON.stringify(metricsDoc, null, 2), "utf-8");
  await writeReport(metricsDoc);

  console.log(`\n=== HANDOVER ${passed} passed, ${results.length - passed} failed, ${results.length} total ===`);
} finally {
  py.kill();
  await browser.close();
}

process.exit(process.exitCode || 0);

// ---------------- 标准剧本 + 交付记录 ----------------
async function runCanonicalScenario(base) {
  await resetState(base);
  const rejected = [];
  const expectReject = async (label, payload, expectedStatus, expectedCode) => {
    const r = await apiJson(base, "/api/case/S41/send", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    const ok = r.status === expectedStatus && r.body?.error === expectedCode;
    check(`[canonical] ${label}`, ok, `HTTP ${r.status} ${r.body?.error || ""} ${r.body?.message || ""}`);
    rejected.push({ label, request: payload, status: r.status, response: r.body });
    return r;
  };

  let case0 = (await apiJson(base, "/api/case/S41?viewer=B")).body;
  check("[canonical] 初始样本：甲领取 S41（owner=A,v1）", case0.owner === "A" && case0.version === 1);
  check("[canonical] 三段必读材料齐备",
    ["original", "latest", "handover"].every((k) => case0.materials.some((m) => m.key === k)));
  check("[canonical] 甲的建议与未发稿初始可查阅",
    case0.suggestions.some((s) => s.author === "A") && case0.drafts.some((d) => d.author === "A" && d.text.includes(JIA_DRAFT_MARKER)));

  await expectReject("交接前乙尝试发送被拒", { viewer: "B", text: "乙交接前试探", baseVersion: 1 }, 403, "not-owner");

  const sug = await apiJson(base, "/api/case/S41/suggest", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ viewer: "B", text: "乙的建议（标准剧本）：正式回复确认新箱编号 SVC-41-NEW-07，发票联随清单一并补寄。" }),
  });
  check("[canonical] 乙可写建议", sug.status === 200 && sug.body.suggestion.author === "B");

  const mid = await apiJson(base, "/api/case/S41/customer-message", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "duringHandover" }),
  });
  check("[canonical] 交接中客户来信归入 S41", mid.status === 200 && mid.body.message.caseId === "S41");
  const versionAfterMid = mid.body.case.version;

  const takeover = await apiJson(base, "/api/case/S41/takeover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ viewer: "B", baseVersion: versionAfterMid }),
  });
  check("[canonical] 乙确认接班（版本匹配）", takeover.status === 200 && takeover.body.case.owner === "B",
    `v${versionAfterMid} -> v${takeover.body.case.version}`);
  const versionAfterTakeover = takeover.body.case.version;

  await expectReject("交接后甲旧页（baseVersion=1）发送被拒",
    { viewer: "A", text: JIA_DRAFT_MARKER + "：旧页强发", baseVersion: 1 }, 409, "stale-version");
  await expectReject("甲以新版本发送但已非责任人被拒",
    { viewer: "A", text: "甲再发", baseVersion: versionAfterTakeover }, 403, "not-owner");

  const send = await apiJson(base, "/api/case/S41/send", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ viewer: "B", text: YI_CONFIRMED_BODY, baseVersion: versionAfterTakeover }),
  });
  check("[canonical] 乙正式发送受理", send.status === 200 && send.body.accepted === true);
  const reply = send.body.receipt;
  check("[canonical] 实际回复发件人=服务地址", reply.from.address === "service@example.test");
  check("[canonical] 实际回复收件=客户箱", reply.to[0].address === "customer@example.test");
  check("[canonical] 回执经办人=乙", reply.handler === "B" && reply.handlerName === "客服乙" && reply.handlerAddress === "agent-b@example.test");
  check("[canonical] 实际正文=乙确认内容且无甲旧稿", reply.text === YI_CONFIRMED_BODY && !reply.text.includes(JIA_DRAFT_MARKER));

  const follow = await apiJson(base, "/api/case/S41/customer-message", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "afterReply" }),
  });
  const followMsg = follow.body.message;
  check("[canonical] 客户按实际发件头回信到服务箱并关联 Message-ID",
    follow.status === 200 && followMsg.to[0].address === "service@example.test" &&
    followMsg.inReplyTo === reply.messageId && followMsg.caseId === "S41");

  const inbox = (await apiJson(base, "/api/service-inbox")).body;
  const finalCase = (await apiJson(base, "/api/case/S41?viewer=B")).body;

  await writeFile(path.join(HO_DIR, "actual-reply.json"), JSON.stringify({
    scenario: "S41 共享服务交接标准剧本（tests/handover-checks.mjs 自动执行）",
    executedAt: new Date().toISOString(),
    request: { viewer: "B", baseVersion: versionAfterTakeover, text: YI_CONFIRMED_BODY },
    reply,
    envelopeHeaders: {
      From: `${reply.from.name} <${reply.from.address}>`,
      To: reply.to.map((p) => `${p.name} <${p.address}>`).join(", "),
      Cc: (reply.cc || []).map((p) => p.address).join(", "),
      Subject: reply.subject,
      "Message-ID": `<${reply.messageId}>`,
      "X-Handler": `${reply.handlerName} <${reply.handlerAddress}> (account=${reply.handler})`,
      "X-Case-Id": reply.caseId,
    },
    rejectedAttempts: rejected,
  }, null, 2), "utf-8");

  await writeFile(path.join(HO_DIR, "实际回复.txt"), [
    "S41 共享服务交接 · 乙实际送出的正式答复（服务端 records/handover/actual-reply.json 同源）",
    "================================================================",
    `From: ${reply.from.name} <${reply.from.address}>`,
    `To: ${reply.to.map((p) => `${p.name} <${p.address}>`).join(", ")}`,
    `Subject: ${reply.subject}`,
    `Message-ID: <${reply.messageId}>`,
    `X-Handler（回执经办人）: ${reply.handlerName} <${reply.handlerAddress}> (账号 ${reply.handler})`,
    `X-Case-Id: ${reply.caseId}`,
    `Date: ${reply.ts}`,
    "",
    reply.text,
    "",
    "---- 本次剧本中被服务端拒绝的发送尝试（均未落库） ----",
    ...rejected.map((x) => `[HTTP ${x.status} ${x.response?.error}] ${x.label}；请求 viewer=${x.request.viewer} baseVersion=${x.request.baseVersion}`),
  ].join("\n"), "utf-8");

  await writeFile(path.join(HO_DIR, "inbox-records.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    serviceBox: inbox.account,
    messages: inbox.messages,
    followUpAfterActualReply: followMsg,
  }, null, 2), "utf-8");

  await writeFile(path.join(HO_DIR, "到箱记录.txt"), [
    "S41 共享服务箱 · 到箱记录（全部为虚构样本）",
    "==========================================",
    `服务箱地址：${inbox.account.name} <${inbox.account.address}>`,
    `生成时间：${new Date().toISOString()}`,
    "",
    ...inbox.messages.map((m, i) => [
      `[${i + 1}] ${m.ts}  ${m.id}（${m.kind}） 案件 ${m.caseId}`,
      `    发件：${m.from.name} <${m.from.address}>`,
      `    收件：${(m.to || []).map((t) => `${t.name} <${t.address}>`).join(", ")}`,
      m.inReplyTo ? `    In-Reply-To: <${m.inReplyTo}>` : "    In-Reply-To: -",
      `    正文：${m.text}`,
      "",
    ].join("\n")),
    "结论：交接中的补充来信与乙正式答复后的客户回信，均按案件/发件头规则进入 service@example.test 服务箱并归属 S41。",
  ].join("\n"), "utf-8");

  await writeFile(path.join(HO_DIR, "case-final.json"), JSON.stringify(finalCase, null, 2), "utf-8");

  return {
    finalOwner: finalCase.owner,
    finalVersion: finalCase.version,
    replyId: reply.id,
    replyMessageId: reply.messageId,
    serviceInboxCount: inbox.messages.length,
    artifactFiles: ["actual-reply.json", "实际回复.txt", "inbox-records.json", "到箱记录.txt", "case-final.json"],
  };
}

// ---------------- 中文 Markdown 报告 ----------------
async function writeReport(doc) {
  const m = doc.viewportMetrics;
  const row = (v) => {
    const r = v?.replyEntry || {};
    const b = r.beforeProfileArrival || {};
    const a = r.afterProfileArrival || {};
    const rd = v?.readingDistance || {};
    return { r, b, a, rd };
  };
  const md = [];
  md.push("# S41 共享服务交接 · 布局度量与验证报告");
  md.push("");
  md.push(`生成时间：${doc.generatedAt}`);
  md.push("");
  md.push("## 1. 验证结论");
  md.push("");
  md.push(`- 断言汇总：**${doc.checkTotals.passed} passed, ${doc.checkTotals.failed} failed, ${doc.checkTotals.total} total**`);
  for (const key of ["mobile-390x844", "desktop-1024x844"]) {
    const v = m[key];
    if (v) md.push(`- ${key}：到客户资料可读累计 CLS = **${v.clSuntilProfileReadable}**（上限 0.01，${v.clsPass ? "通过" : "未通过"}）；回复入口 Y 位移 = **${v.replyEntry.viewportYDeltaPx} px**。`);
  }
  md.push("- 权限/流程：交接前乙发送 403、交接后甲旧页发送 409、乙接班后发送成功（发件 service@example.test，经办人乙）、客户后续回信入服务箱归 S41，均有断言与记录。");
  md.push("");
  md.push("## 2. 两端资料到达前后：回复入口位置");
  md.push("");
  for (const [title, key] of [["手机 390×844（Chromium，冷开，以乙身份）", "mobile-390x844"], ["桌面 1024×844（Chromium）", "desktop-1024x844"]]) {
    const v = m[key];
    if (!v) continue;
    const { r, b, a } = row(v);
    const cardDy = r.replyCard?.viewportYDeltaPx ??
      (r.replyCard?.before && r.replyCard?.after
        ? Math.round((r.replyCard.after.y - r.replyCard.before.y) * 100) / 100
        : "-");
    md.push(`### ${title}`);
    md.push("");
    md.push("回复入口取 `#ho-send`（“发送正式答复”按钮）的视口坐标 `getBoundingClientRect()`（冷开滚动位置为顶部）：");
    md.push("");
    md.push("| 时刻 | x | y（视口顶） | 宽 | 高 | 相对到达前 Δy |");
    md.push("| --- | --- | --- | --- | --- | --- |");
    md.push(`| 资料到达前（骨架占位） | ${b.x ?? "-"} | ${b.y ?? "-"} | ${b.width ?? "-"} | ${b.height ?? "-"} | 0 |`);
    md.push(`| 资料到达后（正文可读） | ${a.x ?? "-"} | ${a.y ?? "-"} | ${a.width ?? "-"} | ${a.height ?? "-"} | **${r.viewportYDeltaPx}** |`);
    md.push("");
    md.push(`回复入口卡片 \`[data-testid=ho-reply-entry]\` 前后 Δy = **${cardDy} px**。`);
    md.push("");
    md.push("实现方式：客户资料为独立延迟请求（配置 700ms），其槽位 `#ho-profile-slot` 在首屏 HTML/CSS 中以固定 `min-height` 预留，骨架与正文同盒替换；案件时间线/建议/未发稿容器同样预留高度，因此晚到内容不推动回复入口，CLS 由浏览器 Layout Shift 条目实测。");
    md.push("");
  }
  md.push("## 3. 资料到达时同时可读内容（首屏视口内）");
  md.push("");
  for (const [title, key] of [["手机 390×844", "mobile-390x844"], ["桌面 1024×844", "desktop-1024x844"]]) {
    const v = m[key];
    if (!v) continue;
    md.push(`### ${title}`);
    md.push("");
    md.push(`- 到达前同时可见：${v.simultaneouslyReadable.beforeProfileArrival.map((x) => `「${x}」`).join("、") || "（无）"}`);
    md.push(`- 到达后同时可见：${v.simultaneouslyReadable.afterProfileArrival.map((x) => `「${x}」`).join("、") || "（无）"}`);
    md.push("");
  }
  md.push("## 4. 逐项读完所需移动距离");
  md.push("");
  for (const [title, key] of [["手机 390×844", "mobile-390x844"], ["桌面 1024×844", "desktop-1024x844"]]) {
    const v = m[key];
    if (!v) continue;
    const rd = v.readingDistance || {};
    md.push(`### ${title}`);
    md.push("");
    md.push(`- 页面总可滚动高度差：**${rd.maxScrollablePx} px**（scrollHeight ${rd.scrollHeight} − innerHeight ${rd.innerHeight}）`);
    md.push(`- 让最后一个必读块（回复入口）底部进入视口所需滚动：**${rd.readAllScrollDistancePx} px**`);
    md.push(`- 按“原请求 → 最新回复 → 交接说明 → 客户资料 → 回复入口”逐项 scrollIntoView 的累计滚动距离：**${rd.accumulatedScrollDeltaPx} px**`);
    md.push("");
    md.push("| 阅读项 | 滚动后 scrollY (px) | 元素顶部相对视口 (px) |");
    md.push("| --- | --- | --- |");
    for (const p of rd.path || []) md.push(`| ${p.label} | ${p.scrollY} | ${p.viewportTopAfterScroll} |`);
    md.push("");
  }
  md.push("## 5. 业务规则验证（节选，全量见 handover-metrics.json）");
  md.push("");
  md.push("| 断言 | 结果 | 细节 |");
  md.push("| --- | --- | --- |");
  for (const c of doc.checks) {
    md.push(`| ${c.name} | ${c.pass ? "✅ PASS" : "❌ FAIL"} | ${String(c.detail).replace(/\|/g, "／").slice(0, 220)} |`);
  }
  md.push("");
  md.push("## 6. 交付的实际回复与到箱记录");
  md.push("");
  md.push("- 实际回复（JSON，含完整信封/经办人/被拒尝试）：`records/handover/actual-reply.json`");
  md.push("- 实际回复（可直接阅读的邮件头+正文）：`records/handover/实际回复.txt`");
  md.push("- 服务箱到箱记录（JSON）：`records/handover/inbox-records.json`");
  md.push("- 服务箱到箱记录（文本）：`records/handover/到箱记录.txt`");
  md.push("- 最终案件快照：`records/handover/case-final.json`");
  md.push("- 截图：`records/handover/shots/ho-mobile-*.png`、`ho-desktop-*.png`、`ho-h3-*.png`");
  md.push("- HAR：`records/har/ho-h1-mobile-390.har`、`ho-h2-desktop-1024.har`、`ho-h3-stale-old-page.har`");
  md.push("");
  md.push("## 7. 复现方式");
  md.push("");
  md.push("```bash");
  md.push("bash tests/run.sh          # 主任务 45 断言 + S41 交接全套（本脚本）");
  md.push("# 或单独运行交接套件：");
  md.push("NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node tests/handover-checks.mjs");
  md.push("# 手工：/opt/python-3.12/bin/python3 server/lab.py --port 8000");
  md.push("#   甲入口 http://127.0.0.1:8000/?mode=handover&who=A");
  md.push("#   乙入口 http://127.0.0.1:8000/?mode=handover&who=B  （兼容 /?B）");
  md.push("```");
  md.push("");
  await writeFile(path.join(RECORDS, "handover-report.md"), md.join("\n"), "utf-8");
}
