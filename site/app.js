// 本地多账号邮件工作台（修订版）
// 关键修订：
// 1) 冷开只取账号信息与当前箱摘要，绝不预取其他箱或任何正文；正文仅在点击打开时请求。
// 2) 每次切箱/打开都会推进 session 并中止在途正文请求；迟到的旧箱响应既不渲染也不成为操作对象。
// 3) 缓存与操作对象全部带“箱/编号”归属，两箱同名邮件互不串用。
// 4) 已读由服务端在“打开正文”时落账；切箱、摘要、发送回执都不改动已读与其他副本。

const $ = (sel) => document.querySelector(sel);

const state = {
  accounts: null,
  origin: null,
  box: null,
  session: 0,
  current: null, // 当前阅读区操作对象 {box,n,id,subject,attachmentName}
  inboxCache: new Map(),
  bodyCache: new Map(),
  bodyController: null,
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options = {}) {
  const r = await fetch(path, options);
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.json();
}

function saveBlob(bytes, name) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(new Blob([bytes]));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function addrChip(p, cls = "") {
  return `<span class="chip ${cls}">${esc(p.name)} &lt;${esc(p.address)}&gt;</span>`;
}

// ---------- 初始化 ----------
async function init() {
  const meta = await api("/api/accounts");
  state.accounts = meta.accounts;
  state.origin = meta.origin;
  renderSwitcher();
  await switchBox("A");
}

function renderSwitcher() {
  const defs = [
    ["A", `甲箱 · ${state.accounts.A.address}`],
    ["B", `乙箱 · ${state.accounts.B.address}`],
    ["from", `客户箱 · ${state.accounts.from.address}`],
    ["bcc", `密送箱 · ${state.accounts.bcc.address}`],
  ];
  $("#switcher").innerHTML = defs
    .map(([id, label]) => `<button id="switch-${id}" data-box="${id}">${esc(label)}</button>`)
    .join("");
  $("#switcher").querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => switchBox(btn.dataset.box));
  });
}

// ---------- 切箱：隔离一切在途旧箱操作 ----------
async function switchBox(box) {
  state.session += 1;
  state.box = box;
  state.current = null;
  if (state.bodyController) state.bodyController.abort();
  state.bodyController = null;

  document.querySelectorAll("#switcher button").forEach((b) =>
    b.classList.toggle("active", b.dataset.box === box));
  const acc = state.accounts[box];
  $("#whoami").textContent = `当前查看：${acc.name}（${acc.address}）`;
  $("#body-panel").hidden = !(box === "A" || box === "B");
  $("#receipt-panel").hidden = true;
  $("#list").innerHTML = '<span class="empty">加载中…</span>';

  await loadInbox(box);
}

// ---------- 收件箱摘要（不含正文） ----------
async function loadInbox(box) {
  const session = state.session;
  let payload;
  try {
    payload = await api(`/api/inbox/${box}`);
  } catch (err) {
    if (session === state.session) $("#list").innerHTML = `<span class="empty">摘要加载失败：${esc(err.message)}</span>`;
    return;
  }
  // 迟到的摘要响应：当前箱已变，直接丢弃，不渲染、不入当前缓存。
  if (session !== state.session || state.box !== box) return;
  state.inboxCache.set(box, payload);
  renderInbox(box, payload);
}

function renderInbox(box, payload) {
  const parts = [];
  if (box === "A" || box === "B") {
    parts.push(
      ...payload.items.map(
        (m) => `
      <div class="mail-item" data-testid="mail-item" data-box="${box}" data-n="${m.n}" data-id="${esc(m.id)}">
        <strong>#${m.n} ${esc(m.subject)}</strong>
        <span class="addr">${esc(m.id)}</span>
        <span class="badge ${m.unread ? "unread" : "read"}" data-testid="read-badge">${m.unread ? "未读" : "已读"}</span>
        <span class="muted">附件：${m.hasAttachment ? "有" : "无"}</span>
      </div>`
      )
    );
    if (payload.copies?.length) {
      parts.push("<h2>本箱收到的回复副本</h2>");
      parts.push(...payload.copies.map(copyCard));
    }
  } else if (box === "from") {
    parts.push("<p class='muted'>客户箱视角：仅显示客服回复到本箱的副本。</p>");
    parts.push(payload.items.length ? payload.items.map(copyCard) : ['<span class="empty">暂无回复副本</span>']);
  } else {
    parts.push(
      "<p class='muted'>密送箱视角：仅持有原信密送副本；单回/回全都不会投递到本箱。</p>"
    );
    parts.push(payload.items.length ? payload.items.map(originalBccCard) : ['<span class="empty">无副本</span>']);
  }
  $("#list").innerHTML = parts.join("");

  $("#list").querySelectorAll("[data-testid='mail-item']").forEach((node) => {
    node.addEventListener("click", () => openMail(Number(node.dataset.n)));
  });
}

function copyCard(c) {
  const cc = (c.cc || []).map((p) => addrChip(p, "cc")).join("");
  const kindLabel = c.kind === "all" ? "回全副本"
    : c.kind === "handover-reply" ? "S41 交接答复" : "单回副本";
  return `
  <aside class="copy-card" data-testid="copy-card" data-kind="${esc(c.kind)}" data-id="${esc(c.id)}">
    <div><span class="badge copy">${kindLabel}</span>
      <strong>${esc(c.subject)}</strong></div>
    <div class="muted">回复自 ${addrChip(c.from)} · 关联原信 ${esc(c.inReplyTo)}</div>
    <div>收件：${c.to.map(addrChip).join("")}${cc ? " 抄送：" + cc : ""}</div>
    <pre>${esc(c.text)}</pre>
  </aside>`;
}

function originalBccCard(c) {
  return `
  <aside data-testid="bcc-card">
    <div><span class="badge copy">原信密送副本</span><strong>${esc(c.subject)}</strong></div>
    <div class="muted">发件人 ${addrChip(c.from)} · 公开收件人 ${c.to.map(addrChip).join("")}</div>
    <div class="muted">本箱地址不出现在任何回复信封中。</div>
  </aside>`;
}

// ---------- 打开正文（懒加载 + 竞态隔离 + 按箱缓存） ----------
async function openMail(n) {
  const box = state.box;
  if (box !== "A" && box !== "B") return;
  const session = state.session;
  const key = `${box}/${n}`;

  if (state.bodyController) state.bodyController.abort();
  const controller = new AbortController();
  state.bodyController = controller;

  $("#body-panel").hidden = false;
  $("#body-title").textContent = "正文加载中…";
  $("#body-meta").innerHTML = "";
  $("#body-text").innerHTML = '<span class="empty">等待正文响应</span>';
  $("#proof").textContent = "";
  $("#proof-summary").textContent = "完整性填充（proof）";
  $("#file-hint").textContent = "";

  let mail;
  try {
    if (state.bodyCache.has(key)) {
      mail = state.bodyCache.get(key);
    } else {
      mail = await api(`/api/mail/${box}/${n}`, { signal: controller.signal });
      state.bodyCache.set(key, mail);
    }
  } catch (err) {
    if (err.name === "AbortError") return; // 已切箱/换信，旧请求作废
    if (session === state.session) $("#body-text").innerHTML = `<span class="empty">正文加载失败：${esc(err.message)}</span>`;
    return;
  }

  // 关键守卫：旧箱晚到的正文不得进入当前阅读区，也不得成为下载/回复对象。
  if (session !== state.session || state.box !== box) return;

  state.current = {
    box,
    n,
    id: mail.id,
    subject: mail.subject,
    attachmentName: mail.attachmentName,
  };
  renderBody(mail);
  // 正文真正渲染（=打开）后才记本人副本已读；被中止、未渲染的迟到响应不会触发。
  // 该请求独立于正文的 AbortController：只要这封确实被打开过，落账即成立。
  try {
    await api(`/api/read/${box}/${n}`, { method: "POST" });
  } catch (err) {
    // 已读落账失败不影响阅读，角标下次刷新自然修正。
  }
  // 刷新当前箱摘要更新角标（只影响本箱）。
  if (session === state.session && state.box === box) await loadInbox(box);
}

function renderBody(mail) {
  $("#body-title").textContent = `#${mail.n} ${mail.subject}（${mail.id}）`;
  $("#body-meta").innerHTML = `
    <dt>发件人</dt><dd>${addrChip(mail.envelope.from)}</dd>
    <dt>公开收件人</dt><dd>${mail.envelope.to.map(addrChip).join("")}</dd>
    <dt>当前副本</dt><dd>${addrChip(mail.envelope.viewer)}（仅本副本记已读）</dd>`;
  $("#body-text").textContent = mail.body;
  $("#proof").textContent = mail.proof;
  $("#proof-summary").textContent = `完整性填充 proof（${mail.proof.length} 字符）`;
  $("#file-hint").textContent = `归属附件：${mail.attachmentName}`;
  renderReplyPreview();
}

function renderReplyPreview() {
  const cur = state.current;
  if (!cur) return;
  const customer = state.origin.from;
  const other = state.origin.to.find((p) => p.id !== cur.box);
  const single = `单回投递：${customer.name} <${customer.address}>（仅原发件人）`;
  const all = `回全投递：${customer.name} <${customer.address}>；${other.name} <${other.address}>（已排除本账号 ${state.accounts[cur.box].address}）。密送箱不在投递范围。`;
  $("#reply-preview").innerHTML = `<div>${esc(single)}</div><div>${esc(all)}</div>`;
}

// ---------- 附件下载：操作对象随当前阅读区锁定 ----------
$("#btn-file").addEventListener("click", async () => {
  const target = state.current;
  if (!target) return;
  const session = state.session;
  $("#file-hint").textContent = `正在下载 ${target.attachmentName}…`;
  try {
    const r = await fetch(`/api/attachment/${target.box}/${target.n}`);
    if (!r.ok) throw new Error(String(r.status));
    const buf = await r.arrayBuffer();
    if (session !== state.session || !state.current || state.current.id !== target.id) return;
    saveBlob(buf, target.attachmentName);
    $("#file-hint").textContent = `已下载 ${target.attachmentName}（归属 ${target.box} 箱 #${target.n}）`;
  } catch (err) {
    $("#file-hint").textContent = `下载失败：${err.message}`;
  }
});

// ---------- 单回 / 回全 ----------
async function send(mode) {
  const target = state.current;
  if (!target) return;
  const session = state.session;
  const text = $("#reply-text").value;
  let result;
  try {
    result = await api("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ box: target.box, n: target.n, id: target.id, mode, text }),
    });
  } catch (err) {
    showReceipt(`发送失败：${err.message}`, true);
    return;
  }
  if (session !== state.session || !state.current || state.current.id !== target.id) return;
  const receipt = result.receipt;

  // 回执只展示，不改动任何已读状态；失效相关摘要缓存后重新拉取。
  state.inboxCache.delete("from");
  state.inboxCache.delete(target.box);
  if (mode === "all") {
    const other = state.origin.to.find((p) => p.id !== target.box)?.id;
    if (other) state.inboxCache.delete(other);
  }
  await loadInbox(state.box);
  renderReceipt(receipt);
}

function renderReceipt(r) {
  const cc = (r.cc || []).map((p) => addrChip(p, "cc")).join("");
  $("#receipt-panel").hidden = false;
  $("#receipt").innerHTML = `
    <h2>发送受理回执</h2>
    <p><span class="badge copy">${r.kind === "all" ? "回全" : "单回"}</span>
       <strong>${esc(r.subject)}</strong>（${esc(r.id)}）</p>
    <div>发件：${addrChip(r.from)}</div>
    <div>收件：${r.to.map(addrChip).join("")}${cc ? " 抄送：" + cc : ""}</div>
    <p class="muted">密送箱未出现在信封中；本次受理不改变任何副本的已读状态。</p>`;
}

function showReceipt(msg, warn) {
  $("#receipt-panel").hidden = false;
  $("#receipt").innerHTML = `<p class="${warn ? "warn" : ""}">${esc(msg)}</p>`;
}

$("#btn-reply").addEventListener("click", () => send("single"));
$("#btn-reply-all").addEventListener("click", () => send("all"));

init().catch((err) => {
  $("#list").innerHTML = `<span class="empty">初始化失败：${esc(err.message)}</span>`;
});
