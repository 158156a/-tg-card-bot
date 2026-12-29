import hashlib
import ipaddress
import os
import re
import secrets
import sqlite3
import threading
import time
from decimal import Decimal, InvalidOperation

import requests
from flask import Flask, request

TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
ADMIN = int(os.environ["ADMIN_ID"])
SECRET = os.environ["WEBHOOK_SECRET"]

# JUEA / standard epay configuration. Secrets stay in Render environment
# variables and must never be committed to GitHub.
EPAY_PID = os.environ.get("EPAY_PID", "").strip()
EPAY_KEY = os.environ.get("EPAY_KEY", "").strip()
EPAY_API_URL = os.environ.get(
    "EPAY_API_URL", "https://juea.cn/mapi.php"
).strip()
# Comma-separated payment types enabled for this merchant, for example:
# EPAY_TYPES=alipay,wxpay
EPAY_TYPES = [
    item.strip()
    for item in os.environ.get("EPAY_TYPES", "alipay").split(",")
    if item.strip() in {"alipay", "wxpay", "qqpay"}
] or ["alipay"]
PAY_TYPE_NAMES = {
    "alipay": "支付宝",
    "wxpay": "微信支付",
    "qqpay": "QQ钱包",
}
PUBLIC_BASE_URL = (
    os.environ.get("PUBLIC_BASE_URL")
    or os.environ.get("RENDER_EXTERNAL_URL", "")
).rstrip("/")

API = f"https://api.telegram.org/bot{TOKEN}"
app = Flask(__name__)

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
# Tolerate values pasted from a .env snippet, e.g. a leading comment line
# or a "DATABASE_URL=" prefix, by extracting the URL itself.
_url_match = re.search(r"postgres(?:ql)?://\S+", DATABASE_URL)
if _url_match:
    DATABASE_URL = _url_match.group(0).strip("\"'")
if DATABASE_URL.startswith("postgres://"):
    DATABASE_URL = "postgresql://" + DATABASE_URL[len("postgres://"):]


class Database:
    """
    Small adapter so the same code can use persistent Postgres in
    production (DATABASE_URL set, e.g. Neon) and SQLite locally.

    All callers already serialize access with db_lock, so one shared
    connection is sufficient for this bot's scale.
    """

    def __init__(self, database_url):
        self.database_url = database_url
        self.is_postgres = bool(database_url)
        self.in_transaction = False
        self.conn = self._connect()

    def _connect(self):
        if self.is_postgres:
            import psycopg

            return psycopg.connect(
                self.database_url, connect_timeout=15, autocommit=False
            )
        return sqlite3.connect("bot.db", check_same_thread=False)

    def _reconnect(self):
        try:
            self.conn.close()
        except Exception:
            pass
        self.conn = self._connect()
        self.in_transaction = False

    def execute(self, sql, params=()):
        if self.is_postgres:
            sql = sql.replace("?", "%s")
            if sql.strip().upper() == "BEGIN IMMEDIATE":
                # Serialize delivery transactions across processes too.
                cursor = self.conn.cursor()
                cursor.execute("BEGIN")
                cursor.execute("SELECT pg_advisory_xact_lock(20261225)")
                self.in_transaction = True
                return cursor
        try:
            cursor = self.conn.cursor()
            cursor.execute(sql, params)
            return cursor
        except Exception:
            if self.is_postgres and not self.in_transaction:
                # Neon scales to zero when idle and may drop the pooled
                # connection; reconnect once and retry the statement.
                self._reconnect()
                cursor = self.conn.cursor()
                cursor.execute(sql, params)
                return cursor
            raise

    def executemany(self, sql, params):
        if self.is_postgres:
            sql = sql.replace("?", "%s")
        cursor = self.conn.cursor()
        cursor.executemany(sql, params)
        return cursor

    def commit(self):
        self.conn.commit()
        self.in_transaction = False

    def rollback(self):
        try:
            self.conn.rollback()
        finally:
            self.in_transaction = False


db = Database(DATABASE_URL)
db_lock = threading.RLock()

with db_lock:
    id_type = "SERIAL PRIMARY KEY" if db.is_postgres else (
        "INTEGER PRIMARY KEY AUTOINCREMENT"
    )
    user_id_type = "BIGINT" if db.is_postgres else "INTEGER"
    db.execute(
        f"""CREATE TABLE IF NOT EXISTS products(
        id {id_type},
        name TEXT, price TEXT, description TEXT)"""
    )
    db.execute(
        f"""CREATE TABLE IF NOT EXISTS stock(
        id {id_type},
        product_id INTEGER, code TEXT)"""
    )
    db.execute(
        f"""CREATE TABLE IF NOT EXISTS orders(
        id {id_type},
        user_id {user_id_type}, product_id INTEGER, status TEXT)"""
    )

    # Add payment columns without disturbing existing orders.
    if db.is_postgres:
        order_columns = {
            row[0]
            for row in db.execute(
                """SELECT column_name FROM information_schema.columns
                WHERE table_name='orders'"""
            ).fetchall()
        }
    else:
        order_columns = {
            row[1]
            for row in db.execute("PRAGMA table_info(orders)").fetchall()
        }
    for column, definition in {
        "out_trade_no": "TEXT",
        "amount": "TEXT",
        "pay_type": "TEXT",
        "trade_no": "TEXT",
        "delivered_code": "TEXT",
        "paid_at": "TEXT",
    }.items():
        if column not in order_columns:
            db.execute(f"ALTER TABLE orders ADD COLUMN {column} {definition}")

    db.execute(
        """CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_out_trade_no
        ON orders(out_trade_no) WHERE out_trade_no IS NOT NULL"""
    )
    db.commit()


def send(uid, text, keyboard=None):
    data = {"chat_id": uid, "text": text}
    if keyboard:
        data["reply_markup"] = {"inline_keyboard": keyboard}
    try:
        response = requests.post(API + "/sendMessage", json=data, timeout=15)
        return response.ok
    except requests.RequestException:
        app.logger.exception("Failed to send Telegram message")
        return False


def is_admin(uid):
    return uid == ADMIN


def money_str(value):
    """Return a positive amount formatted with two decimal places."""
    try:
        amount = Decimal(str(value).strip())
    except (InvalidOperation, AttributeError) as exc:
        raise ValueError("invalid amount") from exc
    if amount <= 0:
        raise ValueError("amount must be positive")
    return format(amount.quantize(Decimal("0.01")), "f")


def epay_sign(params):
    """Create the standard epay V1 MD5 signature."""
    items = [
        (key, str(value))
        for key, value in params.items()
        if key not in {"sign", "sign_type"} and value not in (None, "")
    ]
    sign_text = "&".join(f"{key}={value}" for key, value in sorted(items))
    return hashlib.md5((sign_text + EPAY_KEY).encode("utf-8")).hexdigest()


def verify_epay_sign(params):
    supplied = str(params.get("sign", "")).lower()
    return bool(EPAY_KEY and supplied and secrets.compare_digest(
        supplied, epay_sign(params)
    ))


def epay_configured():
    return bool(EPAY_PID and EPAY_KEY and PUBLIC_BASE_URL)


def request_client_ip():
    """
    Return the IP that initiated the Telegram webhook request.

    Telegram does not expose the payer's own IP address to bots, but JUEA
    requires a non-empty clientip value when creating an mapi.php order.
    Render places the connecting address in X-Forwarded-For.
    """
    forwarded_for = request.headers.get("X-Forwarded-For", "")
    candidates = [item.strip() for item in forwarded_for.split(",")]
    candidates.append(request.remote_addr or "")
    for candidate in candidates:
        try:
            return str(ipaddress.ip_address(candidate))
        except ValueError:
            continue
    return "127.0.0.1"


def create_epay_payment(
    out_trade_no, pay_type, product_name, amount, client_ip
):
    params = {
        "pid": EPAY_PID,
        "type": pay_type,
        "out_trade_no": out_trade_no,
        "notify_url": f"{PUBLIC_BASE_URL}/notify",
        "return_url": f"{PUBLIC_BASE_URL}/return",
        "name": product_name,
        "money": amount,
        "clientip": client_ip,
        "device": "mobile",
        "sign_type": "MD5",
    }
    params["sign"] = epay_sign(params)

    response = requests.post(EPAY_API_URL, data=params, timeout=20)
    response.raise_for_status()
    result = response.json()
    if str(result.get("code")) != "1":
        message = result.get("msg") or result.get("message") or "创建支付订单失败"
        raise RuntimeError(str(message))
    return result


def deliver_order(order_id):
    """
    Atomically take one stock code and mark the order paid.

    Returns (result, user_id, code), where result is one of:
    delivered, already_delivered, no_stock, not_found, not_pending.
    Telegram messages are sent by the caller after the transaction commits.
    """
    with db_lock:
        try:
            db.execute("BEGIN IMMEDIATE")
            order = db.execute(
                """SELECT user_id, product_id, status, delivered_code
                FROM orders WHERE id=?""",
                (order_id,),
            ).fetchone()

            if not order:
                db.rollback()
                return "not_found", None, None

            user_id, product_id, status, delivered_code = order
            if status == "paid":
                db.rollback()
                return "already_delivered", user_id, delivered_code
            if status not in {"pending", "paid_no_stock"}:
                db.rollback()
                return "not_pending", user_id, delivered_code

            card = db.execute(
                "SELECT id, code FROM stock WHERE product_id=? LIMIT 1",
                (product_id,),
            ).fetchone()
            if not card:
                if status == "pending":
                    # A verified payment can move a pending order to
                    # paid_no_stock in the notify handler. A manual /paid
                    # attempt on an unpaid order must not change its status.
                    pass
                db.rollback()
                return "no_stock", user_id, None

            db.execute("DELETE FROM stock WHERE id=?", (card[0],))
            db.execute(
                """UPDATE orders
                SET status='paid', delivered_code=?, paid_at=?
                WHERE id=?""",
                (
                    card[1],
                    time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime()),
                    order_id,
                ),
            )
            db.commit()
            return "delivered", user_id, card[1]
        except Exception:
            db.rollback()
            raise


def notify_delivery(order_id, user_id, code):
    sent = send(user_id, f"付款已确认！\n\n你的卡密：\n{code}")
    if sent:
        send(ADMIN, f"订单 {order_id} 已自动发货。")
    else:
        send(
            ADMIN,
            f"订单 {order_id} 已付款并分配卡密，但发送给用户失败。"
            f"可使用 /resend {order_id} 重发。",
        )
    return sent


def products(uid):
    with db_lock:
        rows = db.execute("SELECT * FROM products").fetchall()
        if not rows:
            send(uid, "暂时没有商品。")
            return

        for product in rows:
            count = db.execute(
                "SELECT COUNT(*) FROM stock WHERE product_id=?",
                (product[0],),
            ).fetchone()[0]
            text = (
                f"商品：{product[1]}\n"
                f"价格：{product[2]}\n"
                f"介绍：{product[3]}\n"
                f"库存：{count}"
            )
            if count:
                keyboard = [[{
                    "text": "立即购买",
                    "callback_data": f"buy:{product[0]}",
                }]]
                send(uid, text, keyboard)
            else:
                send(uid, text + "\n暂时缺货")


@app.route("/")
def home():
    return "Telegram Bot Running!"


@app.route("/notify", methods=["GET", "POST"])
def epay_notify():
    # Standard epay notifications may arrive as GET or POST parameters.
    params = request.values.to_dict(flat=True)

    if not epay_configured():
        app.logger.error("Epay notify received before configuration is complete")
        return "fail", 503
    if str(params.get("pid", "")) != EPAY_PID:
        return "fail", 403
    if not verify_epay_sign(params):
        app.logger.warning("Epay notify signature verification failed")
        return "fail", 403
    if params.get("trade_status") != "TRADE_SUCCESS":
        return "fail", 400

    out_trade_no = params.get("out_trade_no", "")
    with db_lock:
        order = db.execute(
            """SELECT id, user_id, amount, status
            FROM orders WHERE out_trade_no=?""",
            (out_trade_no,),
        ).fetchone()

    if not order:
        app.logger.warning("Epay notify for unknown out_trade_no")
        return "fail", 404

    order_id, user_id, expected_amount, status = order
    try:
        paid_amount = money_str(params.get("money", ""))
        expected = money_str(expected_amount)
    except ValueError:
        return "fail", 400
    if paid_amount != expected:
        app.logger.warning("Epay notify amount mismatch for order %s", order_id)
        return "fail", 400

    if status == "paid":
        return "success"

    with db_lock:
        db.execute(
            "UPDATE orders SET trade_no=? WHERE id=?",
            (params.get("trade_no"), order_id),
        )
        db.commit()

    try:
        result, delivered_user_id, code = deliver_order(order_id)
    except Exception:
        app.logger.exception("Failed to deliver paid order %s", order_id)
        return "fail", 500

    if result == "delivered":
        notify_delivery(order_id, delivered_user_id, code)
        return "success"
    if result == "already_delivered":
        return "success"
    if result == "no_stock":
        with db_lock:
            db.execute(
                "UPDATE orders SET status='paid_no_stock' WHERE id=?",
                (order_id,),
            )
            db.commit()
        send(user_id, "付款已确认，但当前库存不足。管理员补货后会为你发货。")
        send(
            ADMIN,
            f"订单 {order_id} 已付款但库存不足，请补货后执行 /paid {order_id}。",
        )
        return "success"

    return "fail", 409


@app.route("/return", methods=["GET", "POST"])
def epay_return():
    # The return page is only a user-facing landing page. Delivery is
    # triggered exclusively by the verified asynchronous /notify request.
    return (
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        "<title>支付结果确认中</title></head><body>"
        "<h1>支付结果确认中</h1>"
        "<p>请返回 Telegram 查看订单和卡密。</p>"
        "</body></html>"
    )


def start_payment(uid, product_id, pay_type, client_ip):
    if pay_type not in EPAY_TYPES:
        send(uid, "该支付方式暂未开通。")
        return
    if not epay_configured():
        send(uid, "支付功能尚未配置完成，请联系管理员。")
        send(ADMIN, "用户尝试付款，但 EPAY_PID、EPAY_KEY 或公开地址未配置。")
        return

    with db_lock:
        product = db.execute(
            "SELECT * FROM products WHERE id=?", (product_id,)
        ).fetchone()
        if not product:
            send(uid, "商品不存在。")
            return

        count = db.execute(
            "SELECT COUNT(*) FROM stock WHERE product_id=?", (product_id,)
        ).fetchone()[0]
        if count == 0:
            send(uid, "商品已经售罄。")
            return

        try:
            amount = money_str(product[2])
        except ValueError:
            send(uid, "商品价格配置错误，请联系管理员。")
            send(ADMIN, f"商品 {product_id} 的价格无效：{product[2]}")
            return

        cursor = db.execute(
            """INSERT INTO orders(user_id, product_id, status, amount, pay_type)
            VALUES(?,?,?,?,?) RETURNING id""",
            (uid, product_id, "pending", amount, pay_type),
        )
        order_id = cursor.fetchone()[0]
        out_trade_no = (
            f"TG{int(time.time())}{order_id}{secrets.randbelow(100000):05d}"
        )
        db.execute(
            "UPDATE orders SET out_trade_no=? WHERE id=?",
            (out_trade_no, order_id),
        )
        db.commit()

    try:
        payment = create_epay_payment(
            out_trade_no, pay_type, product[1], amount, client_ip
        )
    except Exception as exc:
        app.logger.exception("Failed to create epay payment")
        send(uid, f"创建支付订单失败：{exc}\n请稍后重试或联系管理员。")
        send(ADMIN, f"订单 {order_id} 创建 JUEA 支付失败：{exc}")
        return

    trade_no = payment.get("trade_no")
    if trade_no:
        with db_lock:
            db.execute(
                "UPDATE orders SET trade_no=? WHERE id=?",
                (str(trade_no), order_id),
            )
            db.commit()

    pay_url = payment.get("payurl") or payment.get("pay_url")
    qr_code = payment.get("qrcode")
    text = (
        f"订单号：{order_id}\n"
        f"商品：{product[1]}\n"
        f"金额：{amount}\n"
        f"支付方式：{PAY_TYPE_NAMES[pay_type]}\n\n"
        "请在支付页面完成付款。付款确认后，卡密会自动发送到这里。"
    )

    if pay_url:
        send(uid, text, [[{"text": "立即支付", "url": str(pay_url)}]])
    elif qr_code:
        send(uid, text + f"\n\n支付链接/二维码内容：\n{qr_code}")
    else:
        send(uid, "支付平台未返回支付链接，请联系管理员。")
        send(ADMIN, f"订单 {order_id} 未收到 payurl 或 qrcode。")


@app.route("/webhook", methods=["POST"])
def webhook():
    if request.headers.get("X-Telegram-Bot-Api-Secret-Token") != SECRET:
        return "Forbidden", 403

    update = request.get_json(silent=True) or {}

    if "callback_query" in update:
        query = update["callback_query"]
        uid = query["from"]["id"]
        data = query.get("data", "")

        try:
            requests.post(
                API + "/answerCallbackQuery",
                json={"callback_query_id": query["id"]},
                timeout=15,
            )
        except requests.RequestException:
            app.logger.exception("Failed to answer Telegram callback query")

        if data.startswith("buy:"):
            try:
                product_id = int(data.split(":", 1)[1])
            except ValueError:
                return "OK"

            with db_lock:
                product = db.execute(
                    "SELECT * FROM products WHERE id=?", (product_id,)
                ).fetchone()
                count = 0
                if product:
                    count = db.execute(
                        "SELECT COUNT(*) FROM stock WHERE product_id=?",
                        (product_id,),
                    ).fetchone()[0]

            if not product:
                send(uid, "商品不存在。")
            elif count == 0:
                send(uid, "商品已经售罄。")
            else:
                keyboard = [[{
                    "text": PAY_TYPE_NAMES[pay_type],
                    "callback_data": f"pay:{product_id}:{pay_type}",
                }] for pay_type in EPAY_TYPES]
                send(
                    uid,
                    f"商品：{product[1]}\n金额：{product[2]}\n\n请选择支付方式：",
                    keyboard,
                )

        elif data.startswith("pay:"):
            parts = data.split(":")
            if len(parts) == 3:
                try:
                    start_payment(
                        uid, int(parts[1]), parts[2], request_client_ip()
                    )
                except ValueError:
                    pass

        return "OK"

    msg = update.get("message", {})
    if not msg or "from" not in msg:
        return "OK"

    uid = msg["from"]["id"]
    text = msg.get("text", "").strip()

    if text == "/start":
        send(uid, "欢迎来到自动发卡商城！\n\n请选择商品：")
        products(uid)

    elif text == "/products":
        products(uid)

    elif text.startswith("/addproduct ") and is_admin(uid):
        try:
            name, price, desc = text[12:].split("|", 2)
            price = money_str(price)
            with db_lock:
                db.execute(
                    "INSERT INTO products(name,price,description) VALUES(?,?,?)",
                    (name.strip(), price, desc.strip()),
                )
                db.commit()
            send(uid, "商品添加成功！")
        except Exception:
            send(uid, "格式：/addproduct 商品名|价格|介绍")

    elif text.startswith("/addstock ") and is_admin(uid):
        try:
            product_id, codes = text[10:].split("|", 1)
            with db_lock:
                for code in codes.split(","):
                    code = code.strip()
                    if code:
                        db.execute(
                            "INSERT INTO stock(product_id,code) VALUES(?,?)",
                            (int(product_id), code),
                        )
                db.commit()
            send(uid, "卡密添加成功！")
        except Exception:
            send(uid, "格式：/addstock 商品ID|卡密1,卡密2")

    elif text.startswith("/paid ") and is_admin(uid):
        try:
            order_id = int(text.split()[1])
            result, user_id, code = deliver_order(order_id)
            if result == "delivered":
                notify_delivery(order_id, user_id, code)
            elif result == "already_delivered":
                send(uid, "订单已经处理。")
            elif result == "no_stock":
                send(uid, "库存不足，无法发货。")
            else:
                send(uid, "订单不存在或已经处理。")
        except Exception:
            app.logger.exception("Manual delivery failed")
            send(uid, "处理失败，请检查订单。")

    elif text.startswith("/resend ") and is_admin(uid):
        try:
            order_id = int(text.split()[1])
            with db_lock:
                order = db.execute(
                    """SELECT user_id, status, delivered_code
                    FROM orders WHERE id=?""",
                    (order_id,),
                ).fetchone()
            if order and order[1] == "paid" and order[2]:
                if send(order[0], f"你的卡密：\n{order[2]}"):
                    send(uid, f"订单 {order_id} 的卡密已重发。")
                else:
                    send(uid, "重发失败，请检查机器人状态。")
            else:
                send(uid, "订单不存在、未付款或没有已分配卡密。")
        except Exception:
            send(uid, "格式：/resend 订单号")

    elif text == "/orders" and is_admin(uid):
        with db_lock:
            rows = db.execute(
                """SELECT id, user_id, product_id, status, amount,
                          pay_type, out_trade_no
                FROM orders ORDER BY id DESC LIMIT 20"""
            ).fetchall()
        send(
            uid,
            "最近订单：\n" + "\n".join(map(str, rows))
            if rows else "暂无订单。",
        )

    elif text == "/admin" and is_admin(uid):
        send(
            uid,
            "👨‍💻 管理员后台\n\n"
            "/orders 查看最近订单\n"
            "/paid 订单号 手动确认并发货\n"
            "/resend 订单号 重发卡密",
        )

    elif text == "/help":
        send(uid, "/start 查看商品\n/products 商品列表\n/help 帮助")

    else:
        send(uid, "发送 /start 查看商品菜单。")

    return "OK"


# Only point the Telegram webhook at this instance when explicitly asked.
# The live bot runs on Cloudflare Workers; a Render restart must not steal
# the webhook back. Set SET_WEBHOOK_ON_START=1 to re-enable.
if PUBLIC_BASE_URL and os.environ.get("SET_WEBHOOK_ON_START") == "1":
    try:
        requests.post(
            API + "/setWebhook",
            json={
                "url": f"{PUBLIC_BASE_URL}/webhook",
                "secret_token": SECRET,
            },
            timeout=20,
        )
    except requests.RequestException:
        app.logger.exception("Failed to set Telegram webhook")

if __name__ == "__main__":
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", 10000)),
    )
