"""本地多账号邮件工作台（修订版 + 共享服务交接 S41）。

纯标准库实现：
- 静态托管前端（site/）与样本数据（data/）；
- 按 lab.json 注入网络延迟，复现旧正文晚到 / 客户资料晚到的竞态场景；
- 摘要 / 正文 / 附件分离：未读清单只取摘要，正文按需打开；
- 已读状态只在“打开正文”时于服务端落账，摘要、切箱、发送回执均不改动；
- 单回只投原发件人；回全按公开地址投递并排除当前发件账号；密送箱永不收回复；
- 各收件箱副本独立持久化（records/state.json）。

共享服务交接（S41）：
- 甲（agent-a）已领取 S41，是初始当前责任人；乙（agent-b）有读取与写建议权限；
- 正式答复只能由“当前责任人”发出，且请求必须携带页面渲染时的案件版本 baseVersion，
  交接后旧页面携带过期版本发送会被 409 拒绝、非责任人发送被 403 拒绝；
- 正式答复的发件头固定为共享服务地址 service@example.test，回执记录实际经办人；
- 交接期间客户的新来信仍挂同一案件 S41，并进入共享服务箱；
- 客户按实际发件头（service@example.test）的后续回复同样按 caseId/Message-ID 归箱。
"""

import argparse
import json
import mimetypes
import os
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = PROJECT_ROOT / "data"
SITE_DIR = PROJECT_ROOT / "site"
MAIL_DIR = DATA_DIR / "mail"
STATE_PATH = PROJECT_ROOT / "records" / "state.json"
HANDOVER_STATE_PATH = PROJECT_ROOT / "records" / "handover-state.json"


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


class Store:
    """线程安全的已读 / 副本持久化存储（主任务多账号邮箱）。"""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.state = {
            "read": {"A": [], "B": []},
            "copies": {"A": [], "B": [], "from": [], "bcc": []},
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                for box in ("A", "B"):
                    self.state["read"][box] = list(saved.get("read", {}).get(box, []))
                for box in ("A", "B", "from", "bcc"):
                    self.state["copies"][box] = list(saved.get("copies", {}).get(box, []))
            except (ValueError, OSError):
                pass

    def _flush(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def is_read(self, box, mail_id):
        with self.lock:
            return mail_id in self.state["read"].get(box, [])

    def mark_read(self, box, mail_id):
        with self.lock:
            bucket = self.state["read"].setdefault(box, [])
            if mail_id not in bucket:
                bucket.append(mail_id)
                self._flush()
            return list(bucket)

    def add_copy(self, box, entry):
        with self.lock:
            self.state["copies"].setdefault(box, []).append(entry)
            self._flush()

    def copies(self, box):
        with self.lock:
            return list(self.state["copies"].get(box, []))

    def reset(self):
        with self.lock:
            self.state = {
                "read": {"A": [], "B": []},
                "copies": {"A": [], "B": [], "from": [], "bcc": []},
            }
            self._flush()


class HandoverError(Exception):
    """交接业务拒绝：携带 HTTP 状态码、机器可读 code 与补充字段。"""

    def __init__(self, status, code, message, **extra):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


class HandoverStore:
    """S41 共享服务案件状态机与持久化（records/handover-state.json）。"""

    def __init__(self, path: Path, seed: dict):
        self.path = path
        self.seed = seed
        self.lock = threading.RLock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.state = self._load()

    def _fresh_case(self):
        case = json.loads(json.dumps(self.seed["case"], ensure_ascii=False))
        case["version"] = int(case.get("version", 1))
        return case

    def _fresh_state(self):
        cid = self.seed["case"]["id"]
        return {"cases": {cid: self._fresh_case()}}

    def _load(self):
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(saved, dict) and isinstance(saved.get("cases"), dict):
                    return saved
            except (ValueError, OSError):
                pass
        return self._fresh_state()

    def _flush(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def reset(self):
        with self.lock:
            self.state = self._fresh_state()
            self._flush()

    def _case_locked(self, cid):
        case = self.state["cases"].get(cid)
        if case is None:
            raise HandoverError(404, "unknown-case", f"未知服务案件：{cid}")
        return case

    def snapshot(self, cid):
        with self.lock:
            return json.loads(json.dumps(self._case_locked(cid), ensure_ascii=False))

    def summary(self):
        with self.lock:
            out = []
            for c in self.state["cases"].values():
                out.append({
                    "id": c["id"],
                    "title": c["title"],
                    "owner": c["owner"],
                    "ownerName": self.seed["operators"][c["owner"]]["name"],
                    "version": c["version"],
                    "status": c["status"],
                    "replyCount": len(c.get("replies", [])),
                    "messageCount": len(c.get("thread", [])),
                })
            return out

    def _check_version(self, case, base_version):
        if base_version is None:
            return
        try:
            base = int(base_version)
        except (TypeError, ValueError):
            raise HandoverError(400, "bad-version", "baseVersion 必须是整数")
        if base != int(case["version"]):
            raise HandoverError(
                409,
                "stale-version",
                "案件已在交接中发生变更，旧页面的回复入口已失效，请刷新案件后再办理",
                currentVersion=case["version"],
                baseVersion=base,
                owner=case["owner"],
            )

    @staticmethod
    def _viewer(payload):
        viewer = payload.get("viewer")
        if viewer not in ("A", "B"):
            raise HandoverError(400, "bad-viewer", "viewer 必须是 A（客服甲）或 B（客服乙）")
        return viewer

    def takeover(self, cid, payload):
        viewer = self._viewer(payload)
        with self.lock:
            case = self._case_locked(cid)
            self._check_version(case, payload.get("baseVersion"))
            if case["owner"] == viewer:
                return {"ok": True, "changed": False, "case": self.snapshot(cid)}
            previous = case["owner"]
            case["owner"] = viewer
            case["status"] = "handed"
            case["version"] += 1
            case.setdefault("events", []).append({
                "type": "takeover",
                "from": previous,
                "to": viewer,
                "at": now_iso(),
                "note": f"{self.seed['operators'][viewer]['name']} 确认接班，成为 S41 当前责任人",
            })
            self._flush()
            return {"ok": True, "changed": True, "previousOwner": previous,
                    "case": self.snapshot(cid)}

    def add_suggestion(self, cid, payload):
        viewer = self._viewer(payload)
        text = (payload.get("text") or "").strip()
        if not text:
            raise HandoverError(400, "empty-suggestion", "建议内容不能为空")
        with self.lock:
            case = self._case_locked(cid)
            actor = self.seed["operators"][viewer]
            item = {
                "id": f"S41-S{len(case.get('suggestions', [])) + 1}-{time.time_ns()}",
                "caseId": cid,
                "author": viewer,
                "authorName": actor["name"],
                "text": text,
                "ts": now_iso(),
            }
            case.setdefault("suggestions", []).append(item)
            case["version"] += 1
            self._flush()
            return {"ok": True, "suggestion": item, "case": self.snapshot(cid)}

    def save_draft(self, cid, payload):
        viewer = self._viewer(payload)
        text = payload.get("text") or ""
        with self.lock:
            case = self._case_locked(cid)
            actor = self.seed["operators"][viewer]
            drafts = case.setdefault("drafts", [])
            draft = next((d for d in drafts if d.get("author") == viewer), None)
            if draft is None:
                draft = {
                    "id": f"S41-D-{viewer}-{time.time_ns()}",
                    "caseId": cid,
                    "author": viewer,
                    "authorName": actor["name"],
                    "text": text,
                    "updatedAt": now_iso(),
                }
                drafts.append(draft)
            else:
                draft["text"] = text
                draft["updatedAt"] = now_iso()
            case["version"] += 1
            self._flush()
            return {"ok": True, "draft": draft, "case": self.snapshot(cid)}

    def send_reply(self, cid, payload):
        """正式答复：版本校验 + 当前责任人校验，通过后以服务地址发件并记录经办人。"""
        viewer = self._viewer(payload)
        text = payload.get("text") or ""
        if not text.strip():
            raise HandoverError(400, "empty-reply", "正式答复正文不能为空")
        with self.lock:
            case = self._case_locked(cid)
            # 先校验页面版本：交接后甲的旧页 baseVersion 过期 → 409。
            self._check_version(case, payload.get("baseVersion"))
            # 再校验责任人：交接前乙（viewer=B, owner=A）→ 403。
            if case["owner"] != viewer:
                owner_actor = self.seed["operators"][case["owner"]]
                raise HandoverError(
                    403,
                    "not-owner",
                    f"正式答复只能由当前责任人（{owner_actor['name']}）发送；"
                    f"{self.seed['operators'][viewer]['name']} 当前只有读取与写建议权限",
                    owner=case["owner"],
                    viewer=viewer,
                )
            service = self.seed["service"]
            customer = self.seed["customer"]
            actor = self.seed["operators"][viewer]
            ns = time.time_ns()
            seq = len(case.get("replies", [])) + 1
            latest_inbound = next(
                (m["id"] for m in reversed(case.get("thread", [])) if m.get("direction") == "inbound"),
                case.get("thread", [{}])[0].get("id") if case.get("thread") else None,
            )
            reply = {
                "id": f"S41-R{seq}",
                "caseId": cid,
                "kind": "formal-reply",
                "direction": "outbound",
                "subject": f"Re: {case.get('subject', cid)}",
                "inReplyTo": latest_inbound,
                # 实际发件头固定为共享服务地址，而非操作者个人账号。
                "from": dict(service),
                "to": [dict(customer)],
                "cc": [],
                "text": text,  # 原样保存调用方确认的正文，不并入任何建议/旧稿。
                # 回执记录实际经办人。
                "handler": viewer,
                "handlerName": actor["name"],
                "handlerAddress": actor["address"],
                "versionAtSend": int(case["version"]),
                "messageId": f"s41-r{seq}-{ns}@service.example.test",
                "ts": now_iso(),
            }
            case.setdefault("replies", []).append(reply)
            case.setdefault("thread", []).append(dict(reply))
            case["version"] += 1
            case.setdefault("events", []).append({
                "type": "sent",
                "by": viewer,
                "at": reply["ts"],
                "note": f"{actor['name']} 以服务地址 {service['address']} 发出正式答复（{reply['id']}）",
            })
            self._flush()
            return reply

    def add_customer_message(self, cid, payload):
        """模拟客户来信（交接中补充 / 按实际发件头回信），始终归入同一案件。"""
        kind = payload.get("kind") or "customer-note"
        with self.lock:
            case = self._case_locked(cid)
            sim = self.seed.get("simulation", {}).get(kind) or {}
            text = payload.get("text") or sim.get("text") or "客户来信（演练）"
            subject = payload.get("subject") or sim.get("subject") or f"Re: {case.get('subject', cid)}"
            in_reply_to = payload.get("inReplyTo")
            if not in_reply_to and kind == "afterReply" and case.get("replies"):
                in_reply_to = case["replies"][-1]["messageId"]
            customer = self.seed["customer"]
            service = self.seed["service"]
            ns = time.time_ns()
            msg = {
                "id": f"S41-M{len(case.get('thread', [])) + 1}-{ns}",
                "caseId": cid,
                "direction": "inbound",
                "kind": kind,
                "subject": subject,
                "from": dict(customer),
                "to": [dict(service)],
                "cc": [],
                "text": text,
                "inReplyTo": in_reply_to,
                "ts": now_iso(),
            }
            case.setdefault("thread", []).append(msg)
            case["version"] += 1
            case.setdefault("events", []).append({
                "type": "customer-message",
                "at": msg["ts"],
                "note": f"客户来信归入 {cid}（{kind}），进入共享服务箱",
            })
            self._flush()
            return msg

    def service_inbox(self):
        with self.lock:
            service_addr = self.seed["service"]["address"]
            messages = []
            for c in self.state["cases"].values():
                for m in c.get("thread", []):
                    if m.get("direction") == "inbound" and any(
                        t.get("address") == service_addr for t in m.get("to", [])
                    ):
                        messages.append({**m, "caseId": c["id"]})
            messages.sort(key=lambda m: m.get("ts", ""))
            return {
                "box": "service",
                "account": dict(self.seed["service"]),
                "messages": messages,
            }

    def response_payload(self, cid, viewer):
        case = self.snapshot(cid)
        actors = {
            "A": dict(self.seed["operators"]["A"]),
            "B": dict(self.seed["operators"]["B"]),
            "service": dict(self.seed["service"]),
            "customer": dict(self.seed["customer"]),
        }
        is_viewer = viewer in ("A", "B")
        is_owner = is_viewer and case["owner"] == viewer
        payload = dict(case)
        payload.update({
            "actors": actors,
            "viewer": viewer if is_viewer else None,
            "permissions": {
                "canRead": True,
                "canSuggest": is_viewer,
                "canSaveDraft": is_viewer,
                "canTakeover": case["owner"] != viewer and viewer in ("A", "B"),
                "canSend": is_owner,
                "isOwner": is_owner,
                "owner": case["owner"],
            },
        })
        return payload


def build_app(manifest: dict, store: Store, handover: HandoverStore | None = None):
    accounts = manifest["accounts"]
    origin = manifest["origin"]
    mailboxes = manifest["mailboxes"]
    delays = manifest.get("delay_ms", {})

    def public(person):
        a = accounts[person]
        return {"id": person, "name": a["name"], "address": a["address"]}

    def locate(box, n):
        if box not in mailboxes:
            return None
        for item in mailboxes[box]:
            if item["n"] == n:
                return item
        return None

    def send_envelope(box, mail_id, mode, text):
        """按规则构造回复信封。密送地址在任何分支都不会出现。"""
        customer = public(origin["from"])
        sender = public(box)
        subject = "Re: " + origin["subject"]
        base = {
            "id": f"{mode == 'all' and '回全' or '单回'}-{mail_id}-{time.time_ns()}",
            "kind": mode,
            "inReplyTo": mail_id,
            "subject": subject,
            "text": text or "",
            "from": sender,
            "ts": time.time(),
        }
        if mode == "single":
            # 单回：只投原发件人。
            return {**base, "to": [customer], "cc": []}
        # 回全：公开收件人（客服甲、乙）去掉当前发件账号，原发件人保留。
        others = [public(p) for p in origin["to"] if p != box]
        return {**base, "to": [customer], "cc": others}

    class Handler(BaseHTTPRequestHandler):
        server_version = "LocalMailLab/2.1"

        def log_message(self, fmt, *args):
            pass

        def _json(self, payload, status=200):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _handover_error(self, err: HandoverError):
            body = {"error": err.code, "message": err.message}
            body.update(err.extra)
            self._json(body, err.status)

        def _not_found(self):
            self._json({"error": "not found"}, 404)

        @staticmethod
        def _split_box_n(path):
            # 解析 /api/<资源>/<box>/<n>，非法编号返回 None 由调用方回 404。
            parts = path.strip("/").split("/")
            if len(parts) != 4:
                return None
            try:
                return parts[2], int(parts[3])
            except ValueError:
                return None

        def _read_json_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if not length:
                return {}
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError:
                return {}

        def _maybe_delay(self):
            delay = delays.get(urlparse(self.path).path, 0)
            if delay:
                time.sleep(delay / 1000)

        # ---- 路由 ----
        def do_GET(self):
            self._maybe_delay()
            parsed = urlparse(self.path)
            path = parsed.path
            query = parse_qs(parsed.query)
            try:
                if path == "/api/accounts":
                    return self._json({
                        "accounts": accounts,
                        "origin": {
                            "id": origin["id"],
                            "subject": origin["subject"],
                            "from": public(origin["from"]),
                            "to": [public(p) for p in origin["to"]],
                        },
                    })
                if path.startswith("/api/inbox/"):
                    return self._inbox(path.rsplit("/", 1)[-1])
                if path.startswith("/api/mail/"):
                    return self._mail_body(path)
                if path.startswith("/api/attachment/"):
                    return self._attachment(path)
                if path.startswith("/api/copies/"):
                    return self._copies(path.rsplit("/", 1)[-1])
                if path == "/api/handover":
                    if handover is None:
                        return self._not_found()
                    return self._json({"cases": handover.summary()})
                if path == "/api/service-inbox":
                    if handover is None:
                        return self._not_found()
                    return self._json(handover.service_inbox())
                if path.startswith("/api/case/"):
                    return self._case_get(path, query)
                return self._static(path)
            except HandoverError as err:
                return self._handover_error(err)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        def do_POST(self):
            parsed = urlparse(self.path)
            path = parsed.path
            try:
                if path == "/api/send":
                    return self._send(self._read_json_body())
                if path.startswith("/api/read/"):
                    return self._mark_read(path)
                if path == "/api/reset":
                    store.reset()
                    if handover is not None:
                        handover.reset()
                    return self._json({"ok": True})
                if path.startswith("/api/case/"):
                    return self._case_post(path, self._read_json_body())
                self._not_found()
            except HandoverError as err:
                return self._handover_error(err)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                return

        # ---- 主任务 API 处理 ----
        def _inbox(self, box):
            if box in ("from", "bcc"):
                return self._copies(box)
            if box not in mailboxes:
                return self._not_found()
            items = []
            for item in mailboxes[box]:
                doc = json.loads((MAIL_DIR / item["file"]).read_text(encoding="utf-8"))
                items.append({
                    "n": item["n"],
                    "id": item["id"],
                    "subject": doc["subject"],
                    "unread": not store.is_read(box, item["id"]),
                    "hasAttachment": True,
                })
            # 本箱收到的回复副本与原信并列、各自独立，不参与已读统计。
            self._json({
                "box": box,
                "account": public(box),
                "items": items,
                "copies": store.copies(box),
            })

        def _mail_body(self, path):
            parsed = self._split_box_n(path)
            # /api/mail/<box>/<n>
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            doc = json.loads((MAIL_DIR / item["file"]).read_text(encoding="utf-8"))
            # 纯读取：不在此处落已读。客户端只有在正文真正渲染（打开）后，
            # 才另行调用 POST /api/read；被中止的迟到响应不会改变任何状态。
            self._json({
                "box": box,
                "n": item["n"],
                "id": doc["id"],
                "subject": doc["subject"],
                "body": doc["body"],
                "proof": doc["proof"],
                "attachmentName": item["attachment"],
                "envelope": {
                    "from": public(origin["from"]),
                    "to": [public(p) for p in origin["to"]],
                    "viewer": public(box),
                },
                "read": store.is_read(box, item["id"]),
            })

        def _mark_read(self, path):
            parsed = self._split_box_n(path)
            # /api/read/<box>/<n>
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            read_set = store.mark_read(box, item["id"])
            self._json({"box": box, "id": item["id"], "read": read_set})

        def _attachment(self, path):
            parsed = self._split_box_n(path)
            if not parsed:
                return self._not_found()
            box, n = parsed
            item = locate(box, n)
            if not item:
                return self._not_found()
            data = (MAIL_DIR / item["attachment"]).read_bytes()
            self.send_response(200)
            ctype = mimetypes.guess_type(item["attachment"])[0] or "application/octet-stream"
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header(
                "Content-Disposition",
                f'attachment; filename="{item["attachment"]}"',
            )
            self.end_headers()
            self.wfile.write(data)

        def _copies(self, box):
            if box == "bcc":
                # 密送箱只持有原信副本；回复信封从不包含密送地址。
                entry = {
                    "kind": "original",
                    "id": origin["id"],
                    "subject": origin["subject"],
                    "from": public(origin["from"]),
                    "to": [public(p) for p in origin["to"]],
                    "receivedAsBcc": public("bcc"),
                }
                return self._json({"box": "bcc", "account": public("bcc"), "items": [entry]})
            if box != "from":
                return self._not_found()
            return self._json({"box": "from", "account": public("from"), "items": store.copies("from")})

        def _send(self, payload):
            box = payload.get("box")
            mail_id = payload.get("id")
            mode = payload.get("mode")
            if box not in ("A", "B") or mode not in ("single", "all"):
                return self._json({"error": "bad request"}, 400)
            try:
                n = int(payload.get("n", 0))
            except (TypeError, ValueError):
                return self._json({"error": "bad request"}, 400)
            if not locate(box, n):
                return self._json({"error": "unknown mail"}, 404)
            envelope = send_envelope(box, mail_id, mode, payload.get("text", ""))
            # 受理：原发件人（客户箱）必得副本；回全另投另一公开客服箱的同级副本。
            store.add_copy("from", envelope)
            if mode == "all":
                other = next((p for p in origin["to"] if p != box), None)
                if other:
                    store.add_copy(other, {**envelope, "receivedAs": "cc"})
            # 密送箱不在任何信封内，两种回复都不会落进密送箱。
            # 发送回执不改变任何已读状态。
            self._json({"accepted": True, "receipt": envelope})

        # ---- 共享服务交接 S41 API ----
        def _case_get(self, path, query):
            if handover is None:
                return self._not_found()
            parts = path.strip("/").split("/")
            # /api/case/<cid> 或 /api/case/<cid>/profile
            if len(parts) == 3:
                cid = parts[2]
                viewer = (query.get("viewer") or [None])[0]
                return self._json(handover.response_payload(cid, viewer))
            if len(parts) == 4 and parts[3] == "profile":
                cid = parts[2]
                case = handover.snapshot(cid)
                return self._json({"caseId": cid, "profile": case.get("profile", {})})
            return self._not_found()

        def _case_post(self, path, payload):
            if handover is None:
                return self._not_found()
            parts = path.strip("/").split("/")
            # /api/case/<cid>/<action>
            if len(parts) != 4:
                return self._not_found()
            cid, action = parts[2], parts[3]
            if action == "takeover":
                return self._json(handover.takeover(cid, payload))
            if action == "suggest":
                return self._json(handover.add_suggestion(cid, payload))
            if action == "draft":
                return self._json(handover.save_draft(cid, payload))
            if action == "send":
                reply = handover.send_reply(cid, payload)
                # 同步一份到主任务“客户箱”副本视图，保持多账号工作台一致；
                # 发件头仍是服务地址，经办人信息随回执保留。
                store.add_copy("from", {
                    "id": reply["id"],
                    "kind": "handover-reply",
                    "caseId": cid,
                    "inReplyTo": reply.get("inReplyTo"),
                    "subject": reply["subject"],
                    "text": reply["text"],
                    "from": reply["from"],
                    "to": reply["to"],
                    "cc": reply["cc"],
                    "ts": reply["ts"],
                    "handler": {"id": reply["handler"], "name": reply["handlerName"],
                                 "address": reply["handlerAddress"]},
                })
                return self._json({"accepted": True, "receipt": reply,
                                   "case": handover.snapshot(cid)})
            if action == "customer-message":
                msg = handover.add_customer_message(cid, payload)
                return self._json({"ok": True, "message": msg, "case": handover.snapshot(cid)})
            return self._not_found()

        # ---- 静态文件 ----
        def _static(self, path):
            if path == "/":
                path = "/index.html"
            target = (SITE_DIR / path.lstrip("/")).resolve()
            if not str(target).startswith(str(SITE_DIR.resolve())) or not target.is_file():
                return self._not_found()
            data = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or target.suffix in (".js", ".mjs"):
                ctype = "text/html; charset=utf-8" if target.suffix == ".html" else "application/javascript; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

    return Handler


def serve(host, port, manifest, store, handover=None):
    handler = build_app(manifest, store, handover)
    with ThreadingHTTPServer((host, port), handler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://{host}:{httpd.server_port}"
        finally:
            httpd.shutdown()
            thread.join()


def main():
    global MAIL_DIR, DATA_DIR
    parser = argparse.ArgumentParser(description="本地多账号邮件工作台（含共享服务交接 S41）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--data", default=str(DATA_DIR))
    parser.add_argument("--state", default=str(STATE_PATH))
    parser.add_argument("--handover-state", default=str(HANDOVER_STATE_PATH))
    args = parser.parse_args()

    DATA_DIR = Path(args.data)
    MAIL_DIR = DATA_DIR / "mail"
    manifest = json.loads((DATA_DIR / "lab.json").read_text(encoding="utf-8"))
    store = Store(Path(args.state))
    handover_seed = json.loads((DATA_DIR / "handover.json").read_text(encoding="utf-8"))
    handover = HandoverStore(Path(args.handover_state), handover_seed)

    for url in serve(args.host, args.port, manifest, store, handover):
        print(url, flush=True)
        threading.Event().wait()


if __name__ == "__main__":
    main()
