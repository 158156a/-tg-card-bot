import os
import sqlite3
from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup
from telegram.ext import (
    Application, CommandHandler, CallbackQueryHandler,
    ContextTypes
)

TOKEN = os.environ["BOT_TOKEN"]
ADMIN_ID = int(os.environ["ADMIN_ID"])
DB = "cards.db"

def init_db():
    with sqlite3.connect(DB) as c:
        c.execute("""CREATE TABLE IF NOT EXISTS cards
        (id INTEGER PRIMARY KEY, product TEXT, code TEXT)""")

async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    keyboard = [[InlineKeyboardButton("🛒 商品列表", callback_data="products")]]
    await update.message.reply_text(
        "欢迎来到自动发卡商城！\n请选择下面的功能：",
        reply_markup=InlineKeyboardMarkup(keyboard)
    )

async def products(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    with sqlite3.connect(DB) as c:
        rows = c.execute(
            "SELECT product, COUNT(*) FROM cards GROUP BY product"
        ).fetchall()

    if not rows:
        await query.message.reply_text("目前暂无商品库存。")
        return

    keyboard = [
        [InlineKeyboardButton(
            f"{name}（库存：{count}）",
            callback_data=f"buy:{name}"
        )] for name, count in rows
    ]
    await query.message.reply_text(
        "请选择商品：",
        reply_markup=InlineKeyboardMarkup(keyboard)
    )

async def buy(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    await query.answer()
    product = query.data.split(":", 1)[1]

    await context.bot.send_message(
        ADMIN_ID,
        f"📦 新订单请求\n商品：{product}\n"
        f"买家：{query.from_user.id}\n"
        f"用户名：@{query.from_user.username or '无'}\n\n"
        f"核实付款后使用：\n"
        f"/deliver {query.from_user.id} {product}"
    )
    await query.message.reply_text(
        "订单已提交，请联系管理员完成付款。"
    )

async def addstock(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if update.effective_user.id != ADMIN_ID:
        return
    value = " ".join(context.args)
    if "|" not in value:
        await update.message.reply_text(
            "格式：/addstock 商品名称|卡密"
        )
        return

    product, code = value.split("|", 1)
    with sqlite3.connect(DB) as c:
        c.execute(
            "INSERT INTO cards(product,code) VALUES (?,?)",
            (product.strip(), code.strip())
        )
    await update.message.reply_text("✅ 卡密已入库")

async def deliver(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if update.effective_user.id != ADMIN_ID:
        return
    if len(context.args) < 2:
        await update.message.reply_text(
            "格式：/deliver 用户ID 商品名称"
        )
        return

    user_id = int(context.args[0])
    product = " ".join(context.args[1:])

    with sqlite3.connect(DB) as c:
        row = c.execute(
            "SELECT id,code FROM cards WHERE product=? LIMIT 1",
            (product,)
        ).fetchone()

        if not row:
            await update.message.reply_text("❌ 商品库存不足")
            return

        c.execute("DELETE FROM cards WHERE id=?", (row[0],))

    try:
        await context.bot.send_message(
            user_id, f"🎉 付款已确认！\n你的卡密：\n{row[1]}"
        )
        await update.message.reply_text("✅ 发货成功")
    except Exception:
        await update.message.reply_text(
            "发送失败，请检查买家是否启动过机器人。"
        )

def main():
    init_db()
    app = Application.builder().token(TOKEN).build()
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("addstock", addstock))
    app.add_handler(CommandHandler("deliver", deliver))
    app.add_handler(CallbackQueryHandler(products, pattern="^products$"))
    app.add_handler(CallbackQueryHandler(buy, pattern="^buy:"))
    app.run_polling()

if __name__ == "__main__":
    main()
