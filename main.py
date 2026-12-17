import os
import sqlite3
import requests
import hashlib
from flask import Flask, request

TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
ADMIN = int(os.environ["ADMIN_ID"])
SECRET = os.environ["WEBHOOK_SECRET"]

API = f"https://api.telegram.org/bot{TOKEN}"
app = Flask(__name__)

db = sqlite3.connect("bot.db", check_same_thread=False)
db.execute("""CREATE TABLE IF NOT EXISTS products(
id INTEGER PRIMARY KEY AUTOINCREMENT,
name TEXT, price TEXT, description TEXT)""")
db.execute("""CREATE TABLE IF NOT EXISTS stock(
id INTEGER PRIMARY KEY AUTOINCREMENT,
product_id INTEGER, code TEXT)""")
db.execute("""CREATE TABLE IF NOT EXISTS orders(
id INTEGER PRIMARY KEY AUTOINCREMENT,
user_id INTEGER, product_id INTEGER, status TEXT)""")
db.commit()


def send(uid, text, keyboard=None):
    data = {"chat_id": uid, "text": text}
    if keyboard:
        data["reply_markup"] = {"inline_keyboard": keyboard}
    requests.post(API + "/sendMessage", json=data, timeout=15)


def is_admin(uid):
    return uid == ADMIN


def products(uid):
    rows = db.execute("SELECT * FROM products").fetchall()
    if not rows:
        send(uid, "暂时没有商品。")
        return

    for p in rows:
        count = db.execute(
            "SELECT COUNT(*) FROM stock WHERE product_id=?",
            (p[0],)
        ).fetchone()[0]

        text = (
            f"商品：{p[1]}\n"
            f"价格：{p[2]}\n"
            f"介绍：{p[3]}\n"
            f"库存：{count}"
        )

        if count:
            keyboard = [[{
                "text": "立即购买",
                "callback_data": f"buy:{p[0]}"
            }]]
            send(uid, text, keyboard)
        else:
            send(uid, text + "\n暂时缺货")


@app.route("/")
def home():
    return "Telegram Bot Running!"


@app.route("/webhook", methods=["POST"])
def webhook():
    if request.headers.get(
        "X-Telegram-Bot-Api-Secret-Token"
    ) != SECRET:
        return "Forbidden", 403

    update = request.json

    if "callback_query" in update:
        q = update["callback_query"]
        uid = q["from"]["id"]
        data = q["data"]

        requests.post(API + "/answerCallbackQuery",
                      json={"callback_query_id": q["id"]})

        if data.startswith("buy:"):
            pid = int(data.split(":")[1])
            p = db.execute(
                "SELECT * FROM products WHERE id=?", (pid,)
            ).fetchone()

            if not p:
                return "OK"

            count = db.execute(
                "SELECT COUNT(*) FROM stock WHERE product_id=?",
                (pid,)
            ).fetchone()[0]

            if count == 0:
                send(uid, "商品已经售罄。")
                return "OK"

            db.execute(
                "INSERT INTO orders(user_id,product_id,status) VALUES(?,?,?)",
                (uid, pid, "pending")
            )
            db.commit()

            oid = db.execute(
                "SELECT last_insert_rowid()"
            ).fetchone()[0]

            send(
                uid,
                f"订单号：{oid}\n"
                f"商品：{p[1]}\n"
                f"金额：{p[2]}\n\n"
                "请使用支付宝向卖家付款。\n"
                "付款后等待管理员核实到账。"
            )

        return "OK"

    msg = update.get("message", {})
    if not msg:
        return "OK"

    uid = msg["from"]["id"]
    text = msg.get("text", "").strip()

    if text == "/start":
        send(uid, "欢迎来到自动发卡商城！\n\n请选择商品：",
             [[{"text": "商品列表", "callback_data": "unused"}]])
        products(uid)

    elif text == "/products":
        products(uid)

    elif text.startswith("/addproduct ") and is_admin(uid):
        try:
            name, price, desc = text[12:].split("|", 2)
            db.execute(
                "INSERT INTO products(name,price,description) VALUES(?,?,?)",
                (name, price, desc)
            )
            db.commit()
            send(uid, "商品添加成功！")
        except Exception:
            send(uid, "格式：/addproduct 商品名|价格|介绍")

    elif text.startswith("/addstock ") and is_admin(uid):
        try:
            pid, codes = text[10:].split("|", 1)
            for code in codes.split(","):
                code = code.strip()
                if code:
                    db.execute(
                        "INSERT INTO stock(product_id,code) VALUES(?,?)",
                        (int(pid), code)
                    )
            db.commit()
            send(uid, "卡密添加成功！")
        except Exception:
            send(uid, "格式：/addstock 商品ID|卡密1,卡密2")

    elif text.startswith("/paid ") and is_admin(uid):
        try:
            oid = int(text.split()[1])
            db.execute("BEGIN IMMEDIATE")

            order = db.execute(
                "SELECT user_id,product_id,status FROM orders WHERE id=?",
                (oid,)
            ).fetchone()

            if not order or order[2] != "pending":
                db.rollback()
                send(uid, "订单不存在或已经处理。")
                return "OK"

            card = db.execute(
                "SELECT id,code FROM stock WHERE product_id=? LIMIT 1",
                (order[1],)
            ).fetchone()

            if not card:
                db.rollback()
                send(uid, "库存不足，无法发货。")
                return "OK"

            db.execute("DELETE FROM stock WHERE id=?", (card[0],))
            db.execute(
                "UPDATE orders SET status='paid' WHERE id=?", (oid,)
            )
            db.commit()

            send(order[0], f"付款已确认！\n\n你的卡密：\n{card[1]}")
            send(uid, f"订单 {oid} 已发货。")

        except Exception:
            db.rollback()
            send(uid, "处理失败，请检查订单。")

    elif text == "/orders" and is_admin(uid):
        rows = db.execute(
            "SELECT id,user_id,product_id,status FROM orders "
            "ORDER BY id DESC LIMIT 20"
        ).fetchall()

        send(uid, "最近订单：\n" + "\n".join(map(str, rows))
             if rows else "暂无订单。")
    elif text == "/admin" and is_admin(uid):
        send(uid, "👨‍💻 管理员后台\n\n/orders 查看最近订单\n\n管理员功能正在完善中。")
    elif text == "/help":
        send(uid, "/start 查看商品\n/products 商品列表\n/help 帮助")

    else:
        send(uid, "发送 /start 查看商品菜单。")

    return "OK"


url = os.environ["RENDER_EXTERNAL_URL"] + "/webhook"

requests.post(API + "/setWebhook", json={
    "url": url,
    "secret_token": SECRET
}, timeout=20)

if __name__ == "__main__":
    app.run(host="0.0.0.0",
            port=int(os.environ.get("PORT", 10000)))
