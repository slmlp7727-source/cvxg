import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parent
ENV_FILE = ROOT / ".env"


def load_token():
    if not ENV_FILE.exists():
        raise RuntimeError("Не найден .env рядом с bot.py")

    for raw_line in ENV_FILE.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.strip() == "BOT_TOKEN":
            value = value.strip().strip('"').strip("'")
            if value and value != "put_your_bot_token_here":
                return value

    raise RuntimeError("В .env не заполнен BOT_TOKEN. Откройте .env и вставьте токен после BOT_TOKEN=")


TOKEN = load_token()
API = f"https://api.telegram.org/bot{TOKEN}"


def telegram(method, payload=None, timeout=40):
    body = json.dumps(payload or {}).encode("utf-8")
    request = urllib.request.Request(
        f"{API}/{method}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        # Do not print the request URL: it contains the bot token.
        try:
            detail = json.loads(error.read().decode("utf-8")).get("description", "ошибка Telegram API")
        except Exception:
            detail = f"HTTP {error.code}"
        raise RuntimeError(detail) from None
    except urllib.error.URLError as error:
        raise RuntimeError(f"Не удалось подключиться к Telegram: {error.reason}") from None

    if not result.get("ok"):
        raise RuntimeError(result.get("description", "неизвестная ошибка Telegram API"))
    return result.get("result")


def send_message(chat_id, text, reply_markup=None):
    payload = {"chat_id": chat_id, "text": text}
    if reply_markup is not None:
        payload["reply_markup"] = reply_markup
    telegram("sendMessage", payload, timeout=20)


def send_photo(chat_id, photo_path, caption, reply_markup=None):
    boundary = "----PythonTelegramBotBoundary7MA4YWxkTrZu0gW"
    fields = {"chat_id": str(chat_id), "caption": caption}
    if reply_markup is not None:
        fields["reply_markup"] = json.dumps(reply_markup, ensure_ascii=False)

    parts = []
    for name, value in fields.items():
        parts.extend([
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode(),
            value.encode("utf-8"),
            b"\r\n",
        ])

    image = photo_path.read_bytes()
    parts.extend([
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="photo"; filename="{photo_path.name}"\r\n'.encode(),
        b"Content-Type: image/jpeg\r\n\r\n",
        image,
        b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ])
    request = urllib.request.Request(
        f"{API}/sendPhoto",
        data=b"".join(parts),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=40) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("description", "ошибка Telegram API")
        except Exception:
            detail = f"HTTP {error.code}"
        raise RuntimeError(detail) from None
    except urllib.error.URLError as error:
        raise RuntimeError(f"Не удалось загрузить фото в Telegram: {error.reason}") from None

    if not result.get("ok"):
        raise RuntimeError(result.get("description", "неизвестная ошибка Telegram API"))


def load_setting(name, default=""):
    if not ENV_FILE.exists():
        return default
    for raw_line in ENV_FILE.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            if key.strip() == name:
                return value.strip().strip('"').strip("'") or default
    return default


MINI_APP_URL = load_setting("MINI_APP_URL")


def register_with_api(user):
    api_base = load_setting("API_BASE_URL").rstrip("/")
    if not api_base:
        api_base = load_setting("MINI_APP_URL").split("/telegram-miniapp-advanced.html", 1)[0].rstrip("/")
    if not api_base:
        return
    request = urllib.request.Request(
        f"{api_base}/api/bot/register",
        data=json.dumps(user).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Bot-Token": TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            if response.status != 200:
                raise RuntimeError(f"API вернул HTTP {response.status}")
    except (urllib.error.URLError, RuntimeError) as error:
        print(f"Не удалось синхронизировать Telegram-пользователя с API: {error}", flush=True)


def accept_deal_with_api(deal_id, telegram_id):
    api_base = load_setting("API_BASE_URL").rstrip("/")
    if not api_base:
        api_base = load_setting("MINI_APP_URL").split("/telegram-miniapp-advanced.html", 1)[0].rstrip("/")
    if not api_base:
        raise RuntimeError("Заполните API_BASE_URL в .env адресом API на Render")
    request = urllib.request.Request(
        f"{api_base}/api/bot/deals/{urllib.parse.quote(str(deal_id), safe='')}/accept",
        data=json.dumps({"telegramId": telegram_id}).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Bot-Token": TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error", "Не удалось принять сделку")
        except Exception:
            detail = f"API вернул HTTP {error.code}"
        raise RuntimeError(detail) from None
    except urllib.error.URLError as error:
        raise RuntimeError(f"Не удалось подключиться к API: {error.reason}") from None
    if not result.get("ok"):
        raise RuntimeError(result.get("error", "Не удалось принять сделку"))
    return result


def start_keyboard():
    rows = []
    if MINI_APP_URL.startswith("https://"):
        rows.append([{"text": "Открыть Playerok", "web_app": {"url": MINI_APP_URL}}])
        rows.append([
            {"text": "Профиль", "web_app": {"url": MINI_APP_URL + "#tab=profile"}},
            {"text": "Сделки", "web_app": {"url": MINI_APP_URL + "#tab=deals"}},
        ])
        rows.append([{"text": "Чаты", "web_app": {"url": MINI_APP_URL + "#tab=chats"}}])
    rows.extend([
        [
            {"text": "Поддержка", "url": "https://t.me/Christopher77"},
            {"text": "Сайт Playerok", "url": "https://playerok.com/"},
        ],
        [{"text": "Как это работает", "callback_data": "how_it_works"}],
        [{"text": "Официальный канал", "url": "https://t.me/playerok"}],
    ])
    return {"inline_keyboard": rows}


def main():
    me = telegram("getMe", timeout=20)
    username = me.get("username") or "bot"
    print(f"@{username} is running. Напишите боту /start в Telegram.", flush=True)

    offset = None
    while True:
        payload = {"timeout": 30, "allowed_updates": ["message", "callback_query"]}
        if offset is not None:
            payload["offset"] = offset
        try:
            updates = telegram("getUpdates", payload, timeout=40) or []
            for update in updates:
                offset = update["update_id"] + 1

                callback = update.get("callback_query")
                if callback:
                    callback_data = callback.get("data", "")
                    callback_message = callback.get("message") or {}
                    callback_chat_id = (callback_message.get("chat") or {}).get("id")
                    callback_user_id = (callback.get("from") or {}).get("id")
                    if callback_chat_id and callback_data.startswith("accept:"):
                        deal_id = callback_data.partition(":")[2]
                        try:
                            accept_deal_with_api(deal_id, callback_user_id)
                            telegram("answerCallbackQuery", {"callback_query_id": callback["id"], "text": "Сделка принята"}, timeout=20)
                            telegram("editMessageReplyMarkup", {"chat_id": callback_chat_id, "message_id": callback_message.get("message_id"), "reply_markup": {"inline_keyboard": [[{"text": "Открыть Mini App", "web_app": {"url": MINI_APP_URL}}]]}}, timeout=20)
                            send_message(callback_chat_id, "Сделка принята. Передайте товар покупателю согласно условиям сделки. Подробности и дальнейшие этапы доступны в Mini App.")
                        except RuntimeError as error:
                            telegram("answerCallbackQuery", {"callback_query_id": callback["id"], "text": str(error)[:180], "show_alert": True}, timeout=20)
                        continue
                    if callback_chat_id and callback_data == "how_it_works":
                        telegram("answerCallbackQuery", {"callback_query_id": callback["id"]}, timeout=20)
                        explanation = (
                            "🎮 Как устроен Playerok?\n"
                            "Playerok — маркетплейс игровых товаров и услуг. Здесь игроки могут находить друг друга, обсуждать условия и оформлять сделки.\n\n"
                            "🛡️ Перед оплатой внимательно проверьте описание, продавца и все условия сделки. Общайтесь и оплачивайте только через официальные страницы Playerok — не переходите по подозрительным ссылкам из личных сообщений.\n\n"
                            "💬 Если возник вопрос, обратитесь в поддержку через официальный сайт.\n\n"
                            "ℹ️ Условия, способы оплаты и меры защиты зависят от правил сервиса. В этой версии бот помогает участникам согласовать условия, общаться и фиксировать этапы сделки. Оплату стороны организуют самостоятельно; бот не принимает и не переводит деньги и не выступает гарантом."
                        )
                        send_message(callback_chat_id, explanation)
                    continue

                message = update.get("message") or {}
                text = message.get("text", "")
                chat_id = (message.get("chat") or {}).get("id")
                if not chat_id or not text:
                    continue

                command = text.split()[0].split("@", 1)[0].lower()
                if command == "/start":
                    user = message.get("from") or {}
                    if user:
                        register_with_api(user)
                    welcome = (
                        "🅿️ PLAYEROK · маркетплейс игр\n"
                        "━━━━━━━━━━━━━━━━━━━━━━\n\n"
                        "💙 Привет! Сделки — прямо в Telegram.\n\n"
                        "🤝 Условия сделки — видны обеим сторонам\n"
                        "💬 Сделки и чат — во встроенном приложении\n"
                        "🧾 Этапы и история — в одном месте\n"
                        "━━━━━━━━━━━━━━━━━━━━━━\n\n"
                        "👇 Жми «Открыть Playerok» — под сообщением или слева от поля ввода\n\n"
                        "ℹ️ /help — как это работает"
                    )
                    send_photo(chat_id, ROOT / "assets" / "playerok-banner.jpg", welcome, start_keyboard())
                elif command == "/help":
                    help_text = (
                        "🎮 Как устроен Playerok?\n"
                        "Playerok — маркетплейс игровых товаров и услуг. Здесь игроки могут находить друг друга, обсуждать условия и оформлять сделки.\n\n"
                        "🛡️ Перед оплатой внимательно проверьте описание, продавца и все условия сделки. Общайтесь и оплачивайте только через официальные страницы Playerok — не переходите по подозрительным ссылкам из личных сообщений.\n\n"
                        "💬 Если возник вопрос, обратитесь в поддержку через официальный сайт.\n\n"
                        "ℹ️ Условия, способы оплаты и меры защиты зависят от правил сервиса. В этой версии бот помогает участникам согласовать условия, общаться и фиксировать этапы сделки. Оплату стороны организуют самостоятельно; бот не принимает и не переводит деньги и не выступает гарантом."
                    )
                    send_message(chat_id, help_text, start_keyboard())
        except KeyboardInterrupt:
            print("\nБот остановлен.", flush=True)
            return
        except RuntimeError as error:
            print(f"Ошибка: {error}", flush=True)
            if "Conflict" in str(error) or "terminated by other getUpdates" in str(error):
                print("Похоже, уже запущен другой экземпляр бота. Закройте другие окна start.bat.", flush=True)
                return
            time.sleep(3)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        print(f"Не удалось запустить бота: {error}", flush=True)
        sys.exit(1)
