// 共享服务交接 S41 前端（在主任务多账号工作台之上新增的模式）。
// 关键约束：
// 1) 操作者身份来自 URL / 顶部切换（A=客服甲 agent-a，B=客服乙 agent-b），
//    主任务的甲箱/乙箱/客户箱/密送箱与各自账号、邮箱保持不变。
// 2) 正式发送永远提交回复框中“当前操作者本人确认”的正文；甲的建议/未发稿只可查阅或
//    显式载入，不会自动并入；服务端再做责任人 + 案件版本双重校验。
// 3) 客户资料走独立晚到请求，槽位在 HTML/CSS 中固定预留高度，到达前后回复入口不位移。

const $ho = (sel) => document.querySelector(sel);

const HO = {
  cid: "S41",
  who: document.documentElement.dataset.who === "B" ? "B" : "A",
  case: null,
  profileLoaded: false,
};

const HO_KIND_LABEL = {
  "original-request": "原请求",
  duringHandover: "交接中来信",
  afterReply: "按发件头回信",
  "customer-note": "客户来信",
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtTime(ts) {
  if (!ts) return "";
  return String(ts).replace("T", " ").slice(0, 16);
}

async function hoApi(path, options = {}) {
  const r = await fetch(path, options);
  let data = null;
  try {
    data = await r.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!r.ok) {
    const err = new Error(data?.message || `${path} -> ${r.status}`);
    err.status = r.status;
    err.code = data?.error || "http-error";
    err.data = data || {};
    throw err;
  }
  return data;
}

function banner(msg, kind = "info") {
  const el = $ho("#ho-banner");
  el.className = `ho-banner ${kind}`;
  el.textContent = msg;
}

function clearBanner() {
  const el = $ho("#ho-banner");
  el.className = "ho-banner";
  el.textContent = "";
}

// ---------- 模式与操作者切换 ----------
function syncModeTabs(mode) {
  document.querySelectorAll(".mode-tab").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === mode));
}

function setMode(mode) {
  document.documentElement.dataset.mode = mode;
  syncModeTabs(mode);
  const url = new URL(location.href);
  if (mode === "handover") {
    url.searchParams.set("mode", "handover");
    url.searchParams.set("who", HO.who);
    url.searchParams.delete("B");
    url.searchParams.delete("A");
    if (!HO.case) enterHandover();
  } else {
    url.searchParams.delete("mode");
    url.searchParams.delete("who");
    url.searchParams.delete("B");
    url.searchParams.delete("A");
  }
  history.replaceState(null, "", url);
}

function setWho(who) {
  if (who !== "A" && who !== "B") return;
  HO.who = who;
  document.documentElement.dataset.who = who;
  document.querySelectorAll(".ho-who-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.who === who));
  const url = new URL(location.href);
  url.searchParams.set("mode", "handover");
  url.searchParams.set("who", who);
  url.searchParams.delete("B");
  url.searchParams.delete("A");
  history.replaceState(null, "", url);
  $ho("#ho-text").value = "";
  $ho("#ho-receipt").innerHTML = "";
  clearBanner();
  loadCase();
}

$ho("#mode-mail").addEventListener("click", () => setMode("mail"));
$ho("#mode-handover").addEventListener("click", () => setMode("handover"));
document.querySelectorAll(".ho-who-btn").forEach((b) =>
  b.addEventListener("click", () => setWho(b.dataset.who)));

// ---------- 案件加载与渲染 ----------
async function enterHandover() {
  syncWhoButtons();
  await Promise.all([loadCase(), loadProfile()]);
}

function syncWhoButtons() {
  document.querySelectorAll(".ho-who-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.who === HO.who));
}

async function loadCase() {
  try {
    const data = await hoApi(`/api/case/${HO.cid}?viewer=${HO.who}`);
    HO.case = data;
    renderCase(data);
  } catch (err) {
    banner(`案件加载失败：${err.message}`, "error");
  }
}

function renderCase(c) {
  const actors = c.actors || {};
  const ownerActor = actors[c.owner] || { name: c.owner, address: "" };
  const me = actors[HO.who] || { name: HO.who, address: "" };
  const p = c.permissions || {};

  $ho("#ho-status").textContent = c.status === "handed" ? "交接已完成 · 办理中" : "交接中 · 办理中";
  $ho("#ho-owner").textContent = ownerActor.name;
  $ho("#ho-version").textContent = `版本 v${c.version}`;

  const badge = $ho("#ho-perm-badge");
  const hint = $ho("#ho-perm-hint");
  if (p.isOwner) {
    badge.className = "badge owner";
    badge.textContent = `${me.name}是当前责任人 · 可正式发送`;
    hint.textContent =
      `你（${me.name} <${me.address}>）是 S41 当前责任人；正式答复将以服务地址 ` +
      `service@example.test 发出，回执经办人记录为 ${me.name}。发送正文只取回复框中你确认的内容。`;
  } else if (HO.who === "A" && c.owner === "B") {
    badge.className = "badge stale";
    badge.textContent = `交接已完成 · 责任人${ownerActor.name}`;
    hint.textContent =
      `你的旧页面是交接前快照（版本 v 旧），已不是 S41 责任人；在此页点发送会被拒绝（409），请刷新查看乙的办理结果。`;
  } else {
    badge.className = "badge assistant";
    badge.textContent = `${me.name} · 读取 + 写建议`;
    hint.textContent =
      `当前责任人是${ownerActor.name}。你可阅读全部材料、查看其建议与未发稿、提交自己的建议；确认接班前，正式发送会被服务端拒绝（403）。`;
  }

  const take = $ho("#ho-takeover");
  if (HO.who === "B" && c.owner === "A") {
    take.hidden = false;
    take.textContent = "乙确认接班";
  } else {
    take.hidden = true;
  }

  renderThread(c);
  renderSuggestions(c);
  renderDrafts(c);
}

function renderThread(c) {
  const box = $ho("#ho-thread");
  const thread = c.thread || [];
  if (!thread.length) {
    box.innerHTML = '<span class="empty">暂无案件消息</span>';
    return;
  }
  box.innerHTML = thread
    .map((m) => {
      const inbound = m.direction === "inbound";
      const from = m.from ? `${esc(m.from.name)} &lt;${esc(m.from.address)}&gt;` : "";
      const to = (m.to || []).map((t) => `${esc(t.name)} &lt;${esc(t.address)}&gt;`).join("，");
      const kindLabel = HO_KIND_LABEL[m.kind] || (inbound ? "客户来信" : "服务答复");
      const handler = m.handler
        ? `<span class="badge copy" data-testid="ho-msg-handler">回执经办人 ${esc(m.handlerName || m.handler)} · ${esc(m.handlerAddress || "")}</span>`
        : "";
      return `
      <article class="ho-msg ${inbound ? "inbound" : "outbound"}" data-testid="ho-msg"
               data-id="${esc(m.id)}" data-direction="${esc(m.direction)}" data-case="${esc(m.caseId || c.id)}">
        <div class="ho-msg-head">
          <span class="badge ${inbound ? "read" : "copy"}">${inbound ? "客户来信 · " + esc(kindLabel) : "服务箱答复"}</span>
          <strong>${esc(m.subject || "")}</strong>
          <span>${esc(fmtTime(m.ts))}</span>
        </div>
        <div class="ho-msg-head"><span>发件：<span class="addr">${from}</span></span><span>收件：<span class="addr">${to}</span></span></div>
        ${handler ? `<div class="ho-msg-head">${handler}</div>` : ""}
        <p class="ho-msg-text">${esc(m.text || "")}</p>
      </article>`;
    })
    .join("");
}

function renderSuggestions(c) {
  const box = $ho("#ho-suggestions");
  const list = c.suggestions || [];
  box.innerHTML = list.length
    ? list
        .map(
          (s) => `
      <article class="ho-item" data-testid="ho-suggestion" data-author="${esc(s.author)}" data-id="${esc(s.id)}">
        <div class="ho-item-head">
          <span class="badge ${s.author === "A" ? "copy" : "read"}">${esc(s.authorName)}的建议（账号 ${esc(s.author)}）</span>
          <span>${esc(fmtTime(s.ts))}</span>
        </div>
        <p class="ho-item-text">${esc(s.text)}</p>
      </article>`
        )
        .join("")
    : '<span class="empty">暂无建议</span>';
}

function renderDrafts(c) {
  const box = $ho("#ho-drafts");
  const list = c.drafts || [];
  box.innerHTML = list.length
    ? list
        .map(
          (d) => `
      <article class="ho-item" data-testid="ho-draft-card" data-author="${esc(d.author)}" data-id="${esc(d.id)}">
        <div class="ho-item-head">
          <span class="badge copy">${esc(d.authorName)}的未发稿（账号 ${esc(d.author)}）</span>
          <span>更新 ${esc(fmtTime(d.updatedAt))}</span>
        </div>
        <p class="ho-item-text" data-testid="ho-draft-text">${esc(d.text)}</p>
        <div class="ho-draft-actions">
          <button type="button" data-action="load-draft" data-text="${encodeURIComponent(d.text)}"
                  data-testid="ho-load-draft">载入到回复框（需你确认后才会发送）</button>
        </div>
      </article>`
        )
        .join("")
    : '<span class="empty">暂无未发稿</span>';
}

// 未发稿“载入”只把文本放进回复框；是否发送、发送什么仍由当前操作者确认。
$ho("#ho-drafts").addEventListener("click", (e) => {
  const btn = e.target.closest('button[data-action="load-draft"]');
  if (!btn) return;
  $ho("#ho-text").value = decodeURIComponent(btn.dataset.text || "");
  banner("已把该未发稿载入回复框。请自行核对/修改；发送只提交回复框中你确认的正文。", "info");
  $ho("#ho-text").focus();
});

// ---------- 晚到客户资料（独立请求，槽位已预留） ----------
async function loadProfile() {
  const slot = $ho("#ho-profile-slot");
  try {
    const data = await hoApi(`/api/case/${HO.cid}/profile`);
    renderProfile(data.profile || {});
    HO.profileLoaded = true;
  } catch (err) {
    slot.setAttribute("aria-busy", "false");
    slot.innerHTML = `<div class="ho-skeleton-box">客户资料加载失败：${esc(err.message)}</div>`;
    $ho("#ho-profile-state").textContent = "（加载失败）";
  }
}

function renderProfile(p) {
  const slot = $ho("#ho-profile-slot");
  const initial = (p.customerName || "客").slice(0, 1);
  const needs = (p.needs || []).map((n) => `<li>${esc(n)}</li>`).join("");
  slot.innerHTML = `
    <div class="ho-profile-data" data-testid="ho-profile-ready">
      <div class="ho-pf-head">
        <div class="ho-pf-avatar" aria-hidden="true">${esc(initial)}</div>
        <div style="min-width:0">
          <div class="ho-pf-name">${esc(p.customerName)}</div>
          <div class="muted addr">${esc(p.address)}</div>
        </div>
      </div>
      <dl class="ho-pf-grid">
        <dt>联系电话</dt><dd>${esc(p.phone)}</dd>
        <dt>会员编号</dt><dd>${esc(p.memberNo)}</dd>
        <dt>案件编号</dt><dd>${esc(p.caseNo)}</dd>
        <dt>新箱编号</dt><dd><strong>${esc(p.newBoxNo)}</strong></dd>
        <dt>沟通偏好</dt><dd>${esc(p.prefer)}</dd>
      </dl>
      <ul class="ho-pf-needs">${needs}</ul>
    </div>`;
  slot.setAttribute("aria-busy", "false");
  $ho("#ho-profile-state").textContent = "（已到达）";
}

// ---------- 动作 ----------
function setBusy(btn, busy) {
  btn.disabled = busy;
}

$ho("#ho-refresh").addEventListener("click", async () => {
  clearBanner();
  await loadCase();
  banner("已刷新案件状态与版本。", "info");
});

$ho("#ho-takeover").addEventListener("click", async () => {
  if (!HO.case) return;
  const btn = $ho("#ho-takeover");
  setBusy(btn, true);
  try {
    await hoApi(`/api/case/${HO.cid}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewer: HO.who, baseVersion: HO.case.version }),
    });
    await loadCase();
    banner(`乙已确认接班：S41 当前责任人变为客服乙（agent-b@example.test）。交接期间客户的来信仍归 S41 同一案件。`, "ok");
  } catch (err) {
    await loadCase();
    banner(`接班被拒绝（${err.status || err.code}）：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

$ho("#ho-suggest-send").addEventListener("click", async () => {
  const input = $ho("#ho-suggest-text");
  const text = input.value.trim();
  if (!text) {
    banner("建议内容不能为空。", "error");
    return;
  }
  const btn = $ho("#ho-suggest-send");
  setBusy(btn, true);
  try {
    await hoApi(`/api/case/${HO.cid}/suggest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewer: HO.who, text }),
    });
    input.value = "";
    await loadCase();
    banner(`建议已提交并保存在 S41（作者：${HO.who === "B" ? "客服乙" : "客服甲"}）；建议不会成为正式答复。`, "ok");
  } catch (err) {
    banner(`建议提交失败（${err.status || err.code}）：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

$ho("#ho-draft-save").addEventListener("click", async () => {
  const text = $ho("#ho-text").value;
  const btn = $ho("#ho-draft-save");
  setBusy(btn, true);
  try {
    await hoApi(`/api/case/${HO.cid}/draft`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewer: HO.who, text }),
    });
    await loadCase();
    banner("已存为你本人的未发稿（仅本账号可继续编辑）；它不会被自动发送。", "ok");
  } catch (err) {
    banner(`未发稿保存失败（${err.status || err.code}）：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

$ho("#ho-send").addEventListener("click", async () => {
  if (!HO.case) return;
  const text = $ho("#ho-text").value;
  const btn = $ho("#ho-send");
  setBusy(btn, true);
  try {
    const data = await hoApi(`/api/case/${HO.cid}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewer: HO.who, text, baseVersion: HO.case.version }),
    });
    renderReceipt(data.receipt);
    await loadCase();
    banner("正式答复已受理：发件人是共享服务地址，回执已记录你为经办人。", "ok");
  } catch (err) {
    $ho("#ho-receipt").innerHTML = "";
    // 403/409 都刷新案件快照，让旧页面的责任人/版本显示与服务端一致。
    if (err.status === 403 || err.status === 409) await loadCase();
    banner(`发送被拒绝（HTTP ${err.status || "?"} · ${err.code}）：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

function renderReceipt(r) {
  const to = (r.to || []).map((p) => `<span class="chip">${esc(p.name)} &lt;${esc(p.address)}&gt;</span>`).join("");
  $ho("#ho-receipt").innerHTML = `
    <div class="ho-receipt-card" data-testid="ho-receipt-card">
      <h3>发送受理回执（实际回复）</h3>
      <p><span class="badge owner">正式答复已发出</span> <strong>${esc(r.subject)}</strong>
         <span class="muted">${esc(r.id)}</span></p>
      <p>实际发件头：<span class="chip" data-testid="ho-from">${esc(r.from.name)} &lt;${esc(r.from.address)}&gt;</span></p>
      <p>收件人：${to}</p>
      <p>回执经办人：<span class="badge copy" data-testid="ho-handler">${esc(r.handlerName)} · ${esc(r.handlerAddress)}（账号 ${esc(r.handler)}）</span></p>
      <p class="muted" style="word-break:break-all">Message-ID：${esc(r.messageId)} · 案件 ${esc(r.caseId)} · 发送时版本 v${esc(r.versionAtSend)}</p>
      <pre class="ho-sent-body" data-testid="ho-sent-body">${esc(r.text)}</pre>
    </div>`;
}

$ho("#ho-customer-mid").addEventListener("click", async () => {
  const btn = $ho("#ho-customer-mid");
  setBusy(btn, true);
  try {
    await hoApi(`/api/case/${HO.cid}/customer-message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "duringHandover" }),
    });
    await loadCase();
    banner("客户在交接过程中的补充来信已到达，并归入同一案件 S41 与共享服务箱。", "info");
  } catch (err) {
    banner(`客户来信演练失败：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

$ho("#ho-customer-reply").addEventListener("click", async () => {
  const btn = $ho("#ho-customer-reply");
  setBusy(btn, true);
  try {
    await hoApi(`/api/case/${HO.cid}/customer-message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "afterReply" }),
    });
    await loadCase();
    banner("客户按正式答复的实际发件头（service@example.test）回信，已进入共享服务箱并挂在 S41。", "ok");
  } catch (err) {
    banner(`客户回信演练失败：${err.message}`, "error");
  } finally {
    setBusy(btn, false);
  }
});

// ---------- 启动：仅当首屏就是交接模式时拉取数据 ----------
syncModeTabs(document.documentElement.dataset.mode === "handover" ? "handover" : "mail");
syncWhoButtons();
if (document.documentElement.dataset.mode === "handover") {
  enterHandover().catch((err) => banner(`交接工作台初始化失败：${err.message}`, "error"));
}
