#!/usr/bin/env python3
"""
手書きノート 同期サーバー(PC側で動かす)

iPad のアプリから送られたノートを、PC のフォルダに PDF とバックアップ(JSON)として保存する。
Python 標準ライブラリだけで動く(証明書の作成にだけ openssl コマンドを使う)。

  python server/handnote_server.py              # 起動
  python server/handnote_server.py --out D:/ノート  # 保存先フォルダを指定(次回以降も記憶)

起動すると2つのポートを開く:
  - HTTPS  8443: アプリからの送受信用(自分で作った証明書を使う)
  - HTTP   8080: iPad に証明書をインストールするためのページ(証明書のダウンロードのみ)

アプリは HTTPS の GitHub Pages で動いているため、Safari の制限で HTTP のサーバーには送れない。
そこで、自分専用の認証局(CA)の証明書を作り、iPad に「信頼する証明書」として入れてもらう。
"""

import argparse
import hmac
import json
import os
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# 証明書・設定の置き場所。秘密鍵と合言葉が入るので、アプリのフォルダ(GitHub に上げる場所)とは分ける
DATA_DIR = Path.home() / ".handnote-server"
CONFIG_PATH = DATA_DIR / "config.json"
DEFAULT_OUT = Path.home() / "手書きノート"
MAX_BODY = 200 * 1024 * 1024  # 受け付ける最大サイズ(200MB)
ID_RE = re.compile(r"^[a-z0-9]{1,40}$")
SERVER_CERT_DAYS = 397        # iOS が受け付けるサーバー証明書の有効期間内に収める
BACKUP_DIRNAME = "_バックアップ"


# ---------------------------------------------------------------------------
# 設定
# ---------------------------------------------------------------------------

def load_config():
    if CONFIG_PATH.exists():
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    return {}


def save_config(cfg):
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# 証明書(openssl コマンドで作成)
# ---------------------------------------------------------------------------

def find_openssl():
    """openssl コマンドを探す。Windows では Git for Windows に同梱のものも探す"""
    path = shutil.which("openssl")
    if path:
        return path
    for p in (
        r"C:\Program Files\Git\usr\bin\openssl.exe",
        r"C:\Program Files\Git\mingw64\bin\openssl.exe",
        r"C:\Program Files (x86)\Git\usr\bin\openssl.exe",
    ):
        if os.path.exists(p):
            return p
    sys.exit("openssl が見つかりません。Windows では Git for Windows をインストールしてください。"
             "(Linux: sudo apt install openssl)")


def openssl(*args):
    # 日本語を含むパスで失敗しないよう、作業フォルダを DATA_DIR にして相対パスで渡す
    r = subprocess.run([find_openssl(), *args], cwd=DATA_DIR, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit("openssl でエラー:\n" + r.stderr)


def local_ips():
    """この PC の LAN 内 IPv4 アドレス一覧"""
    ips = set()
    try:
        # 実際には通信しない。外向きに使われるアドレスを調べるための定番の方法
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))
            ips.add(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    ips = {ip for ip in ips if not ip.startswith(("127.", "169.254."))}

    # 家庭の Wi-Fi で使われるアドレス(192.168.x.x 等)を先頭にする。
    # 100.64〜127.x.x は VPN(Tailscale 等)で使われることが多いので後ろへ
    def priority(ip):
        a, b = (int(x) for x in ip.split(".")[:2])
        if a == 192 and b == 168:
            return 0
        if a == 10 or (a == 172 and 16 <= b <= 31):
            return 1
        return 2
    return sorted(ips, key=lambda ip: (priority(ip), ip))


def ensure_ca():
    """自分専用の認証局(CA)を作る(初回のみ)。これを iPad にインストールして信頼させる"""
    if (DATA_DIR / "ca.key").exists() and (DATA_DIR / "ca.crt").exists():
        return
    print("認証局(CA)の証明書を作成しています…")
    (DATA_DIR / "ca.cnf").write_text(
        "[req]\n"
        "distinguished_name = dn\n"
        "x509_extensions = v3_ca\n"
        "prompt = no\n"
        "[dn]\n"
        "CN = HandNote Local CA\n"
        "O = HandNote\n"
        "[v3_ca]\n"
        "basicConstraints = critical, CA:TRUE\n"
        "keyUsage = critical, keyCertSign, cRLSign\n"
        "subjectKeyIdentifier = hash\n",
        encoding="ascii",
    )
    openssl("req", "-x509", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
            "-keyout", "ca.key", "-out", "ca.crt", "-days", "3650", "-config", "ca.cnf")
    # iPad でインストールしやすい DER 形式も用意
    der = ssl.PEM_cert_to_DER_cert((DATA_DIR / "ca.crt").read_text(encoding="ascii"))
    (DATA_DIR / "ca.cer").write_bytes(der)
    # 新しい CA になったのでサーバー証明書も作り直す
    for name in ("server.crt", "server.key", "server.json"):
        (DATA_DIR / name).unlink(missing_ok=True)


def ensure_server_cert(ips):
    """サーバー証明書を用意する。PC の IP アドレスが変わったり期限が近づいたら自動で作り直す"""
    meta_path = DATA_DIR / "server.json"
    if meta_path.exists() and (DATA_DIR / "server.crt").exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if set(ips) <= set(meta["ips"]) and meta["expires"] - time.time() > 30 * 86400:
            return
    print("サーバー証明書を作成しています… (IP: " + ", ".join(ips) + ")")
    alt = ["DNS.1 = localhost", "IP.1 = 127.0.0.1"]
    alt += [f"IP.{i + 2} = {ip}" for i, ip in enumerate(ips)]
    (DATA_DIR / "server.cnf").write_text(
        "[req]\n"
        "distinguished_name = dn\n"
        "prompt = no\n"
        "[dn]\n"
        "CN = HandNote Server\n"
        "[v3]\n"
        "basicConstraints = CA:FALSE\n"
        "keyUsage = critical, digitalSignature, keyEncipherment\n"
        "extendedKeyUsage = serverAuth\n"
        "subjectAltName = @alt\n"
        "[alt]\n" + "\n".join(alt) + "\n",
        encoding="ascii",
    )
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
            "-keyout", "server.key", "-out", "server.csr", "-config", "server.cnf")
    openssl("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key",
            "-CAcreateserial", "-out", "server.crt", "-days", str(SERVER_CERT_DAYS), "-sha256",
            "-extfile", "server.cnf", "-extensions", "v3")
    meta_path.write_text(json.dumps({
        "ips": ips,
        "expires": time.time() + SERVER_CERT_DAYS * 86400,
    }), encoding="utf-8")


# ---------------------------------------------------------------------------
# ノートの保存
# ---------------------------------------------------------------------------

class Store:
    """保存先フォルダの管理。
    <保存先>/<タイトル>.pdf
    <保存先>/_バックアップ/<ノートID>.json
    <保存先>/_バックアップ/index.json   … ノートID → タイトル・更新日時・PDFファイル名
    """

    def __init__(self, out_dir: Path):
        self.out = out_dir
        self.backup_dir = out_dir / BACKUP_DIRNAME
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        self.index_path = self.backup_dir / "index.json"
        self.lock = threading.Lock()

    def load_index(self):
        if self.index_path.exists():
            return json.loads(self.index_path.read_text(encoding="utf-8"))
        return {}

    def save_index(self, index):
        write_atomic(self.index_path, json.dumps(index, ensure_ascii=False, indent=1).encode("utf-8"))

    def save_backup(self, note_id, body: bytes):
        data = json.loads(body.decode("utf-8"))  # 壊れたデータは保存しない
        note = data["note"]
        if note["id"] != note_id:
            raise ValueError("ID が一致しません")
        with self.lock:
            write_atomic(self.backup_dir / f"{note_id}.json", body)
            index = self.load_index()
            entry = index.get(note_id, {})
            entry.update(title=note["title"], updated=note["updated"])
            index[note_id] = entry
            self.save_index(index)

    def save_pdf(self, note_id, title, body: bytes):
        if not body.startswith(b"%PDF"):
            raise ValueError("PDF ではありません")
        with self.lock:
            index = self.load_index()
            entry = index.get(note_id, {"title": title, "updated": 0})
            old = entry.get("pdf")
            # 他のノートが使っているファイル名は避ける(同じタイトルのノートが複数あっても上書きしない)
            used = {e.get("pdf") for k, e in index.items() if k != note_id}
            base = safe_filename(title)
            name, n = f"{base}.pdf", 2
            while name in used:
                name, n = f"{base} ({n}).pdf", n + 1
            write_atomic(self.out / name, body)
            # タイトルが変わった時は古い PDF を消す(同じノートのものだけ)
            if old and old != name:
                (self.out / old).unlink(missing_ok=True)
            entry["pdf"] = name
            index[note_id] = entry
            self.save_index(index)
            return name

    def list_backups(self):
        index = self.load_index()
        return [
            {"id": k, "title": v.get("title", ""), "updated": v.get("updated", 0)}
            for k, v in index.items()
            if (self.backup_dir / f"{k}.json").exists()
        ]

    def read_backup(self, note_id):
        p = self.backup_dir / f"{note_id}.json"
        return p.read_bytes() if p.exists() else None


def safe_filename(s):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", s or "").strip().strip(".")
    return s[:100] or "note"


def write_atomic(path: Path, data: bytes):
    """途中で止まっても壊れたファイルが残らないよう、一時ファイルに書いてから置き換える"""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


# ---------------------------------------------------------------------------
# HTTPS サーバー(アプリからの送受信)
# ---------------------------------------------------------------------------

class TLSServer(ThreadingHTTPServer):
    """接続ごとのスレッド内で TLS の握手をする HTTPS サーバー。
    (待ち受けソケットごと暗号化すると、握手しない接続が1つあるだけで全体が止まるため)"""

    def __init__(self, addr, handler, ctx: ssl.SSLContext):
        super().__init__(addr, handler)
        self.ctx = ctx

    def finish_request(self, request, client_address):
        request.settimeout(30)
        try:
            tls = self.ctx.wrap_socket(request, server_side=True)
        except (ssl.SSLError, OSError):
            return  # 証明書を信頼していない端末からの接続など
        try:
            self.RequestHandlerClass(tls, client_address, self)
        finally:
            tls.close()


def make_api_handler(store: Store, token: str):
    class ApiHandler(BaseHTTPRequestHandler):
        server_version = "HandNote"

        def log_message(self, fmt, *args):
            pass  # 標準のアクセスログは出さない(必要な所だけ print する)

        # CORS: GitHub Pages(別のオリジン)のアプリから呼べるようにする
        def cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "X-Token, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")

        def reply(self, status, body=b"", ctype="application/json; charset=utf-8"):
            if isinstance(body, (dict, list)):
                body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            elif isinstance(body, str):
                body = body.encode("utf-8")
            self.send_response(status)
            self.cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def authorized(self):
            got = self.headers.get("X-Token", "")
            if hmac.compare_digest(got.encode(), token.encode()):
                return True
            self.reply(401, {"error": "unauthorized"})
            return False

        def query(self):
            q = parse_qs(urlparse(self.path).query)
            return {k: v[0] for k, v in q.items()}

        def note_id(self):
            nid = self.query().get("id", "")
            if not ID_RE.match(nid):
                self.reply(400, {"error": "bad id"})
                return None
            return nid

        def read_body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                self.reply(413, {"error": "bad size"})
                return None
            return self.rfile.read(length)

        def do_OPTIONS(self):
            self.send_response(204)
            self.cors()
            self.end_headers()

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/":
                # Safari でこのページが開ければ、証明書が正しく信頼されている
                self.reply(200, PAGE_OK, "text/html; charset=utf-8")
            elif path == "/api/ping":
                if self.authorized():
                    self.reply(200, {"ok": True, "out": str(store.out)})
            elif path == "/api/backups":
                if self.authorized():
                    self.reply(200, store.list_backups())
            elif path == "/api/backup":
                if not self.authorized():
                    return
                nid = self.note_id()
                if nid:
                    data = store.read_backup(nid)
                    if data is None:
                        self.reply(404, {"error": "not found"})
                    else:
                        self.reply(200, data)
            else:
                self.reply(404, {"error": "not found"})

        def do_PUT(self):
            path = urlparse(self.path).path
            if path not in ("/api/pdf", "/api/backup"):
                return self.reply(404, {"error": "not found"})
            if not self.authorized():
                return
            nid = self.note_id()
            if not nid:
                return
            body = self.read_body()
            if body is None:
                return
            title = self.query().get("title", "")
            try:
                if path == "/api/pdf":
                    name = store.save_pdf(nid, title, body)
                    log(f"保存: {name}")
                else:
                    store.save_backup(nid, body)
                self.reply(200, {"ok": True})
            except (ValueError, KeyError, json.JSONDecodeError) as e:
                self.reply(400, {"error": str(e)})

    return ApiHandler


# ---------------------------------------------------------------------------
# HTTP サーバー(iPad に証明書をインストールするためのページ)
# ---------------------------------------------------------------------------

def make_setup_handler(https_port):
    class SetupHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/handnote-ca.cer":
                body = (DATA_DIR / "ca.cer").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/x-x509-ca-cert")
                self.send_header("Content-Disposition", 'attachment; filename="handnote-ca.cer"')
            elif path == "/":
                host = (self.headers.get("Host") or "").split(":")[0]
                body = PAGE_SETUP.replace("{HTTPS_URL}", f"https://{host}:{https_port}").encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
            else:
                body = b"not found"
                self.send_response(404)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return SetupHandler


PAGE_STYLE = """<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:-apple-system,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;line-height:1.7}
a.btn{display:inline-block;background:#26468c;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none}
code{background:#eee;padding:2px 6px;border-radius:4px}</style>"""

PAGE_SETUP = """<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>手書きノート 証明書のインストール</title>
""" + PAGE_STYLE + """</head><body>
<h1>手書きノート 証明書のインストール</h1>
<p>iPad の Safari でこのページを開き、次の手順で証明書を入れてください(最初の1回だけ)。</p>
<ol>
<li><a class="btn" href="/handnote-ca.cer">証明書をダウンロード</a> →「許可」</li>
<li>iPad の「設定」→ 上部の「プロファイルがダウンロードされました」→「インストール」</li>
<li>「設定」→「一般」→「情報」→ いちばん下の「証明書信頼設定」→「HandNote Local CA」をオンにする</li>
<li>確認: <a href="{HTTPS_URL}/">{HTTPS_URL}/</a> を開いて「接続OK」と出れば完了</li>
</ol>
<p>アプリの「PC同期」に入力するアドレス: <code>{HTTPS_URL}</code></p>
</body></html>"""

PAGE_OK = """<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>接続OK</title>
""" + PAGE_STYLE + """</head><body>
<h1>✅ 接続OK</h1>
<p>証明書は正しく信頼されています。手書きノートのアプリに戻り、「PC同期」でこのアドレスと合言葉を入力してください。</p>
</body></html>"""


def log(msg):
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# 起動
# ---------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser(description="手書きノート 同期サーバー")
    ap.add_argument("--out", help="ノートの保存先フォルダ(指定すると記憶されます)")
    ap.add_argument("--port", type=int, default=8443, help="HTTPS のポート(既定 8443)")
    ap.add_argument("--setup-port", type=int, default=8080, help="証明書配布ページのポート(既定 8080)")
    ap.add_argument("--new-token", action="store_true", help="合言葉を作り直す")
    args = ap.parse_args()

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    cfg = load_config()
    if args.out:
        cfg["out"] = str(Path(args.out).expanduser().resolve())
    if args.new_token or not cfg.get("token"):
        # 合言葉: 入力しやすいよう英小文字と数字 12文字
        alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
        cfg["token"] = "".join(secrets.choice(alphabet) for _ in range(12))
    cfg.setdefault("out", str(DEFAULT_OUT))
    save_config(cfg)

    ips = local_ips()
    ensure_ca()
    ensure_server_cert(ips)

    store = Store(Path(cfg["out"]))

    # 証明書配布用の HTTP サーバー(別スレッド)
    setup = ThreadingHTTPServer(("0.0.0.0", args.setup_port), make_setup_handler(args.port))
    threading.Thread(target=setup.serve_forever, daemon=True).start()

    # アプリ用の HTTPS サーバー
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(DATA_DIR / "server.crt", DATA_DIR / "server.key")
    httpd = TLSServer(("0.0.0.0", args.port), make_api_handler(store, cfg["token"]), ctx)

    ip = ips[0] if ips else "<PCのIPアドレス>"
    print()
    print("=" * 60)
    print(" 手書きノート 同期サーバーを起動しました")
    print("=" * 60)
    print(f" 保存先フォルダ : {store.out}")
    print(f" アプリに入力するアドレス : https://{ip}:{args.port}")
    print(f" 合言葉                   : {cfg['token']}")
    print()
    print(f" [初回のみ] iPad の Safari で http://{ip}:{args.setup_port} を開き、証明書をインストール")
    if len(ips) > 1:
        print(f" (この PC の他のアドレス: {', '.join(ips[1:])})")
    print(" 終了するには Ctrl+C")
    print("=" * 60, flush=True)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n終了しました")


if __name__ == "__main__":
    main()
