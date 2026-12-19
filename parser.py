"""
Автономный асинхронный парсер раздела продаж FunPay (https://funpay.com/orders/trade).

Селекторы сверены с живой HTML-разметкой FunPay и с реализацией
`Account.get_sales()` / `Account.get_sells()` из FunPayAPI (FunPayCardinal):

    a.tc-item                                       -- карточка заказа
      ├─ class "warning"                            -- возврат (иначе "info" -- оплачен, иначе закрыт)
      ├─ .tc-date-time                              -- "13 декабря, 12:27" | "вчера, 12:27" | "сегодня, 12:27"
      ├─ .tc-order                                  -- "#QY5WDZAL"  (8 симв., A-Z0-9)
      ├─ .order-desc > div (первый)                 -- название лота (+ опции), ".text-muted" -- "<Игра>, <Категория>"
      ├─ .tc-user .media-user-name > span           -- никнейм покупателя
      ├─ .tc-status                                 -- "Закрыт" | "Возврат" | "Оплачен"
      └─ .tc-price                                  -- "100.00 ₽"
    input[name="continue"][type="hidden"]           -- курсор следующей страницы (POST/GET с continue=<id заказа>)

Режимы работы:
    full  -- полная выгрузка всей истории заказов (проход по всем страницам);
    quick -- быстрая инкрементальная догрузка: идём по страницам от новых к старым,
             останавливаемся на первом уже сохранённом в базе order_id,
             попутно обновляем статусы незакрытых сделок (paid -> completed/refunded).

Запуск из командной строки:
    python parser.py full
    python parser.py quick
"""
import asyncio
import logging
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import aiohttp
from bs4 import BeautifulSoup
from dotenv import load_dotenv

from database import init_db, save_orders

load_dotenv()

BASE_URL = "https://funpay.com"
SALES_URL = f"{BASE_URL}/orders/trade"
PAUSE_SECONDS = 1.5
REQUEST_TIMEOUT = 30

# Время на странице FunPay отображается по Москве (UTC+3), без времени может быть только,
# если сервер настроен на другую зону -- берём максимум из локальной зоны и МСК.
MSK = timezone(timedelta(hours=3))
MAX_PAGES = 1000

logger = logging.getLogger("funpay.parser")


# --------------------------------------------------------------------------- #
#                     Прогресс (используется в /api/sync/status)              #
# --------------------------------------------------------------------------- #
@dataclass
class SyncProgress:
    state: str = "idle"  # idle | running | done | error
    mode: Optional[str] = None
    pages_done: int = 0
    orders_found: int = 0
    orders_saved: int = 0
    total_orders: int = 0
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    error: Optional[str] = None
    log: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "state": self.state,
            "mode": self.mode,
            "pages_done": self.pages_done,
            "orders_found": self.orders_found,
            "orders_saved": self.orders_saved,
            "total_orders": self.total_orders,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "error": self.error,
            "log": self.log[-20:],
        }

    def add_log(self, message: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        self.log.append(f"[{ts}] {message}")
        logger.info(message)


# --------------------------------------------------------------------------- #
#                              Вспомогательные функции                        #
# --------------------------------------------------------------------------- #
# Родительный падеж (как в "12 декабря, 8:58") + именительный, ru / uk / en
_MONTHS = {
    "января": 1, "январь": 1,
    "февраля": 2, "февраль": 2,
    "марта": 3, "март": 3,
    "апреля": 4, "апрель": 4,
    "мая": 5, "май": 5,
    "июня": 6, "июнь": 6,
    "июля": 7, "июль": 7,
    "августа": 8, "август": 8,
    "сентября": 9, "сентябрь": 9,
    "октября": 10, "октябрь": 10,
    "ноября": 11, "ноябрь": 11,
    "декабря": 12, "декабрь": 12,
    # украинский
    "січня": 1, "лютого": 2, "березня": 3, "квітня": 4, "травня": 5, "червня": 6,
    "липня": 7, "серпня": 8, "вересня": 9, "жовтня": 10, "листопада": 11, "грудня": 12,
    # английский
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12,
}

_TODAY_WORDS = ("сегодня", "сьогодні", "today")
_YESTERDAY_WORDS = ("вчера", "вчора", "yesterday")


def parse_price(text: str) -> float:
    """Извлекает число из строки цены вида '1 234,56 ₽', '100.00 ₽', '$12.50', '12,50 €'."""
    if not text:
        return 0.0
    text = text.replace("\u00a0", " ").replace("\u202f", " ").replace("\u2009", " ")
    m = re.search(r"[\d\s]+(?:[.,]\d+)?", text)
    if not m:
        return 0.0
    raw = re.sub(r"\s+", "", m.group(0)).strip(".,")
    if "," in raw and "." in raw:
        if raw.rfind(",") > raw.rfind("."):
            raw = raw.replace(".", "").replace(",", ".")
        else:
            raw = raw.replace(",", "")
    elif "," in raw:
        # "1,234.56" (англ. разделитель тысяч) vs "12,50" (десятичная запятая)
        tail = raw.rsplit(",", 1)[1]
        raw = raw.replace(",", ".") if len(tail) != 3 else raw.replace(",", "")
    try:
        return float(raw)
    except ValueError:
        return 0.0


def extract_currency(text: str) -> str:
    """Код валюты из строки цены: RUB | USD | EUR."""
    s = text or ""
    if "€" in s or "EUR" in s.upper():
        return "EUR"
    if "$" in s or "USD" in s.upper():
        return "USD"
    return "RUB"


def _funpay_tz() -> timezone:
    """FunPay показывает время по Москве; если машина в той же (или восточнее) зоне -- берём локальную."""
    local = datetime.now().astimezone().tzinfo or MSK
    offset = datetime.now(local).utcoffset() or timedelta(0)
    return local if offset >= timedelta(hours=3) else MSK


def parse_date(text: str, now: Optional[datetime] = None) -> Optional[datetime]:
    """
    Парсит даты FunPay в форматах страницы продаж и общих форматов:
        '13 декабря, 12:27'      (год текущий; в будущем -> прошлый год)
        '12 декабря, 8:58'
        'сегодня, 12:27' | 'вчера, 12:27'  (ru/uk/en)
        '12 марта 2025, 14:22' | '12.03.2025 14:22' | ISO и т.п.
    """
    if not text:
        return None
    text = text.replace("\u00a0", " ").strip()
    if not text:
        return None

    now = now or datetime.now(_funpay_tz()).replace(tzinfo=None)
    low = text.lower()

    # "сегодня, ЧЧ:ММ" / "вчера, ЧЧ:ММ"
    m_time = re.search(r"(\d{1,2}):(\d{2})", text)
    for words, delta_days in ((_TODAY_WORDS, 0), (_YESTERDAY_WORDS, 1)):
        if any(w in low for w in words):
            base = now - timedelta(days=delta_days)
            if m_time:
                hour, minute = int(m_time.group(1)), int(m_time.group(2))
            else:
                hour = minute = 0
            try:
                return base.replace(hour=hour, minute=minute, second=0, microsecond=0)
            except ValueError:
                return None

    # Основной формат страницы продаж: "13 декабря, 12:27" / "13 декабря 2025, 12:27" / с годом после времени
    m = re.match(
        r"^(\d{1,2})\s+([A-Za-zА-Яа-яЁёІіЇїЄєҐґ]+)(?:\s+(\d{4}))?\s*,?\s*(?:в\s+|at\s+)?(?:(\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\s*,?\s*(\d{4}))?\s*(?:г\.?|года?)?$",
        text,
    )
    if m:
        day = int(m.group(1))
        month_name = m.group(2).lower()
        month = _MONTHS.get(month_name) or _MONTHS.get(month_name[:3])
        explicit_year = m.group(3) or m.group(7)
        hour = int(m.group(4)) if m.group(4) else 0
        minute = int(m.group(5)) if m.group(5) else 0
        second = int(m.group(6)) if m.group(6) else 0
        if month:
            try:
                if explicit_year:
                    return datetime(int(explicit_year), month, day, hour, minute, second)
                candidate = datetime(now.year, month, day, hour, minute, second)
                # FunPay не показывает год: дата "в будущем" (на пару дней из-за часовых поясов)
                # однозначно относится к прошлому году.
                if candidate > now + timedelta(days=2):
                    candidate = candidate.replace(year=now.year - 1)
                return candidate
            except ValueError:
                return None

    # Числовые / ISO форматы
    for fmt in (
        "%d.%m.%Y %H:%M:%S",
        "%d.%m.%Y %H:%M",
        "%d.%m.%Y",
        "%d.%m.%y %H:%M",
        "%d.%m.%y",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M:%SZ",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d",
    ):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue

    # Запасной вариант: "12 марта 2025" без времени и т.п.
    m = re.search(r"(\d{1,2})\s+([а-яёa-z]+)\s+(\d{4})", low)
    if m:
        month = _MONTHS.get(m.group(2)) or _MONTHS.get(m.group(2)[:3])
        if month:
            try:
                return datetime(int(m.group(3)), month, int(m.group(1)))
            except ValueError:
                return None
    return None


def normalize_status(raw: str) -> str:
    """
    Приводит статус к одному из: completed, refunded, paid.
    FunPay: "Закрыт" (выполнен), "Возврат", "Оплачен" (в работе); EN: Closed / Refunded / Paid.
    """
    s = (raw or "").strip().lower()
    if any(k in s for k in ("возврат", "refund", "отмен", "cancel", "спор", "арбитр", "arbitr")):
        return "refunded"
    if any(k in s for k in ("закрыт", "заверш", "выполнен", "подтвержд", "complete", "closed")):
        return "completed"
    # "Оплачен" / "Paid" / "В работе" и всё неизвестное -- в работе
    return "paid"


def _status_from_classes(classes: List[str]) -> Optional[str]:
    """Классы a.tc-item: 'warning' -> возврат, 'info' -> оплачен (в работе), иначе -- закрыт."""
    cls = set(classes or [])
    if "warning" in cls:
        return "refunded"
    if "info" in cls:
        return "paid"
    return None


def split_subcategory(text: str) -> Tuple[str, str]:
    """
    'PUBG Mobile, Популярность' -> ('PUBG Mobile', 'Популярность').
    Берём первое вхождение ", " (названия игр/категорий сами запятых не содержат).
    """
    text = re.sub(r"\s+", " ", (text or "")).strip()
    if not text:
        return "", ""
    if ", " in text:
        game, category = text.split(", ", 1)
        return game.strip(), category.strip()
    return text, ""


# --------------------------------------------------------------------------- #
#                                  Парсер                                     #
# --------------------------------------------------------------------------- #
class FunPayParser:
    def __init__(self, golden_key: Optional[str] = None, progress: Optional[SyncProgress] = None):
        self.golden_key = (golden_key or os.getenv("FUNPAY_GOLDEN_KEY") or "").strip()
        self.progress = progress or SyncProgress()
        self._headers = {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
            ),
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
            "Referer": BASE_URL + "/",
        }
        if self.golden_key:
            self._headers["Cookie"] = f"golden_key={self.golden_key}; cookie_prefs=1"

    # ------------------------- Сетевые запросы ---------------------------- #
    async def _fetch_page(
        self,
        session: aiohttp.ClientSession,
        page: int = 1,
        continue_token: Optional[str] = None,
    ) -> str:
        """
        Загружает страницу продаж.
        Как и FunPayAPI.Account.get_sales():
          * первая страница -- GET /orders/trade (с фильтрами в query);
          * следующие -- с параметром continue=<id заказа> (POST, а при отказе -- GET ?continue=).
        Pagination-номер page используется только как fallback (?page=N).
        """
        if continue_token:
            try:
                async with session.post(SALES_URL, data={"continue": continue_token}, timeout=REQUEST_TIMEOUT) as resp:
                    if resp.status == 200:
                        return await resp.text()
                    if resp.status not in (404, 405):
                        resp.raise_for_status()
            except aiohttp.ClientError as exc:
                logger.debug("POST continue=%s не удался (%s), пробуем GET", continue_token, exc)

            async with session.get(SALES_URL, params={"continue": continue_token}, timeout=REQUEST_TIMEOUT) as resp:
                if resp.status == 200:
                    return await resp.text()
                if resp.status not in (400, 404):
                    resp.raise_for_status()
            logger.debug("continue-токен %s не принят, fallback на GET page=%s", continue_token, page)

        params = {"page": page} if page > 1 else None
        async with session.get(SALES_URL, params=params, timeout=REQUEST_TIMEOUT) as resp:
            if resp.status in (401, 403):
                raise PermissionError("FunPay отклонил golden_key (401/403). Проверьте cookie в .env")
            resp.raise_for_status()
            html = await resp.text()
            if "/account/login" in str(resp.url) and 'class="tc-item' not in html:
                raise PermissionError("FunPay перенаправил на страницу входа: golden_key недействителен или истёк.")
            return html

    @staticmethod
    def _extract_continue_token(soup: BeautifulSoup) -> Optional[str]:
        """Курсор следующей страницы: <input type="hidden" name="continue" value="...">."""
        inp = soup.find("input", {"name": "continue"})
        if inp and inp.get("value"):
            return inp["value"]
        for el in soup.select("[data-continue]"):
            token = el.get("data-continue")
            if token:
                return token
        meta = soup.select_one("meta[name='continue']")
        if meta and meta.get("content"):
            return meta["content"]
        return None

    # --------------------------- Разбор HTML ------------------------------ #
    @staticmethod
    def _parse_order_item(item, now: Optional[datetime] = None) -> Optional[Dict[str, Any]]:
        """
        Разбирает карточку заказа `a.tc-item` со страницы /orders/trade.
        Повторяет логику Account.get_sales() из FunPayAPI, но помехоустойчиво
        (любой отсутствующий элемент не роняет разбор всей страницы).
        """
        classes = item.get("class") or []

        # ID заказа: <div class="tc-order">#QY5WDZAL</div>
        order_id = ""
        order_el = item.select_one(".tc-order")
        if order_el:
            order_id = order_el.get_text(strip=True).lstrip("#").strip()
        if order_id and not re.fullmatch(r"[A-Za-z0-9]+", order_id):
            order_id = ""
        if not order_id:
            href = item.get("href") or ""
            m = re.search(r"/orders/([A-Za-z0-9]+)", href)
            if m:
                order_id = m.group(1)
        if not order_id:
            return None

        # Дата: <div class="tc-date-time">13 декабря, 12:27</div>
        date_text = ""
        date_el = item.select_one(".tc-date-time")
        if date_el:
            date_text = date_el.get_text(" ", strip=True)
        parsed_date = parse_date(date_text, now=now)

        # Описание: первый <div> в .order-desc -- название лота (+ опции),
        # .order-desc .text-muted -- "<Игра>, <Категория>"
        title = ""
        game = ""
        category = ""
        desc = item.select_one(".order-desc")
        if desc:
            first_div = desc.find("div", recursive=False) or desc.find("div")
            if first_div:
                title = first_div.get_text(" ", strip=True)
            muted = desc.select_one(".text-muted")
            if muted:
                game, category = split_subcategory(muted.get_text(" ", strip=True))

        # Покупатель: .tc-user .media-user-name > span
        buyer = "Неизвестно"
        buyer_el = item.select_one(".media-user-name span") or item.select_one(".media-user-name")
        if buyer_el:
            buyer = buyer_el.get_text(strip=True) or buyer

        # Статус: класс tc-item (warning/info) + подпись .tc-status
        status_text = ""
        status_el = item.select_one(".tc-status")
        if status_el:
            status_text = status_el.get_text(strip=True)
        class_status = _status_from_classes(classes)
        if class_status:
            status = class_status
        elif status_text:
            status = normalize_status(status_text)
        else:
            status = "completed"

        # Цена: .tc-price  ("100.00 ₽"; у продавца -- .tc-seller-sum, но берём именно .tc-price)
        price_el = item.select_one(".tc-price")
        price_text = price_el.get_text(" ", strip=True) if price_el else ""
        price = parse_price(price_text)
        currency = extract_currency(price_text)

        return {
            "order_id": str(order_id),
            "created_at": parsed_date.strftime("%Y-%m-%d %H:%M:%S") if parsed_date else "",
            "game": game or "FunPay",
            "category": category or game or "FunPay",
            "title": title or f"Заказ #{order_id}",
            "buyer": buyer,
            "status": status,
            "price": price,
            "__currency": currency,
        }

    def parse_orders_html(self, html: str, now: Optional[datetime] = None) -> List[Dict[str, Any]]:
        """
        Извлекает заказы из HTML страницы продаж.
        Основной селектор -- `a.tc-item` (как в FunPayAPI). Резервные селекторы
        нужны только для нестандартной/старой разметки.
        """
        soup = BeautifulSoup(html, "html.parser")
        moment = now or datetime.now(_funpay_tz()).replace(tzinfo=None)
        orders: List[Dict[str, Any]] = []

        anchors = soup.select("a.tc-item")
        for item in anchors:
            order = self._parse_order_item(item, now=moment)
            if order:
                orders.append(order)

        # Резерв: строки таблиц со ссылкой на заказ (на случай иной вёрстки)
        if not anchors:
            rows = soup.select("tr[data-order-id], tr.order-item, .order-item[data-order-id]")
            for row in rows:
                order = self._parse_order_row(row, now=moment)
                if order:
                    orders.append(order)

        seen: Dict[str, Dict[str, Any]] = {}
        for o in orders:
            seen[o["order_id"]] = o
        return FunPayParser._finalize(list(seen.values()), moment=moment)

    @staticmethod
    def _finalize(
        orders: List[Dict[str, Any]],
        moment: Optional[datetime] = None,
        prev_anchor: Optional[datetime] = None,
    ) -> List[Dict[str, Any]]:
        """
        * Убирает служебное поле __currency (в БД его нет).
        * Для заказов без года ("13 декабря, 12:27") с учётом хронологии:
          FunPay идёт от новых к старым и не меняет год посреди списка, поэтому если
          дата новее предыдущей (более свежий заказ шёл раньше) -- это прошлый год;
          заодно -- дата не может быть в будущем.
        * Заказы с пустой датой в базу не попадают.
        """
        moment = moment or datetime.now(_funpay_tz()).replace(tzinfo=None)
        prev: Optional[datetime] = prev_anchor
        result: List[Dict[str, Any]] = []
        for o in orders:
            text = o.pop("created_at", "")
            currency = o.pop("__currency", "RUB")
            o.pop("status_raw", None)
            if not text:
                logger.warning("Заказ %s пропущен: не удалось разобрать дату", o.get("order_id"))
                continue
            dt: Optional[datetime] = datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
            if dt > moment + timedelta(days=2):
                dt = dt.replace(year=dt.year - 1)
            prev = dt if prev is None or dt <= prev + timedelta(days=2) else prev
            o["created_at"] = dt.strftime("%Y-%m-%d %H:%M:%S")
            if currency and currency != "RUB":
                o["currency"] = currency
            result.append(o)
        return result

    @staticmethod
    def _parse_order_row(row, now: Optional[datetime] = None) -> Optional[Dict[str, Any]]:
        """Резервный разбор строки таблицы (data-атрибуты / ссылки /orders/<id>)."""
        order_id = row.get("data-order-id") or row.get("data-id")
        if not order_id:
            link = row.find("a", href=re.compile(r"/orders/(?:trade/)?[A-Za-z0-9]+"))
            if link:
                m = re.search(r"/orders/(?:trade/)?([A-Za-z0-9]+)", link["href"])
                if m:
                    order_id = m.group(1)
        if not order_id:
            return None

        title = row.get("data-title") or ""
        lot_link = row.find("a", href=re.compile(r"/(lots|chips|gains)/"))
        if lot_link:
            title = lot_link.get_text(" ", strip=True)

        game, category = split_subcategory(row.get("data-subcategory") or "")
        game = row.get("data-game") or game
        category = row.get("data-category") or category or game

        buyer_el = row.select_one(".buyer, .media-user-name span, .order-buyer")
        buyer = buyer_el.get_text(strip=True) if buyer_el else (row.get("data-buyer") or "Неизвестно")

        status_el = row.select_one(".tc-status, .status, .order-status")
        status = _status_from_classes(row.get("class") or [])
        if not status:
            status = normalize_status(status_el.get_text(strip=True) if status_el else (row.get("data-status") or "completed"))

        price_el = row.select_one(".tc-price, .price, td.price, .order-price")
        price_text = price_el.get_text(" ", strip=True) if price_el else (row.get("data-price") or "0")
        price = parse_price(price_text)

        date_el = row.select_one(".tc-date-time, .date, td.date, time")
        date_text = (date_el.get("datetime") if date_el and date_el.get("datetime") else "") or row.get("data-date") or ""
        if not date_text and date_el:
            date_text = date_el.get_text(" ", strip=True)
        parsed_date = parse_date(date_text, now=now)

        return {
            "order_id": str(order_id),
            "created_at": parsed_date.strftime("%Y-%m-%d %H:%M:%S") if parsed_date else "",
            "game": game or "FunPay",
            "category": category or game or "FunPay",
            "title": title or f"Заказ #{order_id}",
            "buyer": buyer,
            "status": status,
            "price": price,
            "__currency": extract_currency(price_text),
        }

    # -------------------------- Основной цикл ----------------------------- #
    async def run(self, mode: str = "quick", stop_order_id: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        Основной метод синхронизации.
        mode='full'  -- парсим все страницы, пока есть continue-курсор (или новые заказы).
        mode='quick' -- останавливаемся, как только встретили уже сохранённый order_id.

        Важно: заказы на странице идут от новых к старым, поэтому курсор страницы
        определяется ПОСЛЕДНИМ заказом на странице (continue = его ID), а не первым.
        """
        if not self.golden_key:
            raise ValueError("FUNPAY_GOLDEN_KEY не задан. Укажите golden_key в .env или передайте параметром.")

        new_orders: List[Dict[str, Any]] = []
        stop_hit = False
        continue_token: Optional[str] = None
        seen_ids = set()
        last_dt: Optional[datetime] = None

        connector = aiohttp.TCPConnector(ssl=False)
        async with aiohttp.ClientSession(headers=self._headers, connector=connector) as session:
            page = 1
            while page <= MAX_PAGES:
                html = await self._fetch_page(session, page=page, continue_token=continue_token)
                soup = BeautifulSoup(html, "html.parser")
                page_orders = self.parse_orders_html(html)

                if not page_orders:
                    self.progress.add_log(f"Страница {page}: заказов не найдено, выгрузка завершена.")
                    break

                # Курсор следующей страницы: input[name=continue] или ID последнего заказа на странице
                next_token = self._extract_continue_token(soup) or page_orders[-1]["order_id"]
                if next_token == continue_token:
                    # Курсор не сдвинулся -- дальше пойдём по ?page=N как fallback
                    next_token = None

                self.progress.pages_done += 1
                self.progress.orders_found += len(page_orders)
                self.progress.add_log(f"Страница {page}: найдено {len(page_orders)} заказов")

                for order in page_orders:
                    if mode == "quick" and stop_order_id and order["order_id"] == stop_order_id:
                        stop_hit = True
                        break
                    if order["order_id"] in seen_ids:
                        continue
                    seen_ids.add(order["order_id"])
                    new_orders.append(order)

                # Год для дат без года проставляем с учётом хронологии: вся страница разом
                # + якорь -- дата последнего разобранного заказа на предыдущей странице
                prev_anchor = last_dt if page > 1 else None
                new_orders = self._finalize(new_orders, prev_anchor=prev_anchor)
                if new_orders:
                    last_dt = datetime.strptime(new_orders[-1]["created_at"], "%Y-%m-%d %H:%M:%S")
                else:
                    last_dt = prev_anchor

                if mode == "quick" and stop_hit:
                    self.progress.add_log(
                        f"Достигнут сохранённый заказ {stop_order_id}, инкрементальная догрузка завершена."
                    )
                    break

                if not next_token:
                    self.progress.add_log("На странице нет курсора продолжения -- история выгружена полностью.")
                    break

                continue_token = next_token
                page += 1
                await asyncio.sleep(PAUSE_SECONDS)

        return new_orders


# --------------------------------------------------------------------------- #
#                       Автономный запуск из CLI                              #
# --------------------------------------------------------------------------- #
async def _cli(mode: str) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    init_db()
    from database import get_latest_order_id

    parser = FunPayParser()
    parser.progress.state = "running"
    parser.progress.mode = mode
    parser.progress.started_at = datetime.now().isoformat(timespec="seconds")

    try:
        stop_id = get_latest_order_id() if mode == "quick" else None
        orders = await parser.run(mode=mode, stop_order_id=stop_id)
        saved = save_orders(orders)
        parser.progress.orders_saved = saved
        parser.progress.state = "done"
        print(f"Готово: найдено {len(orders)}, сохранено/обновлено {saved}.")
    except Exception as exc:  # noqa: BLE001
        parser.progress.state = "error"
        parser.progress.error = str(exc)
        print(f"Ошибка синхронизации: {exc}", file=sys.stderr)
        raise SystemExit(1)
    finally:
        parser.progress.finished_at = datetime.now().isoformat(timespec="seconds")


if __name__ == "__main__":
    cli_mode = sys.argv[1] if len(sys.argv) > 1 else "quick"
    if cli_mode not in ("full", "quick"):
        print("Использование: python parser.py [full|quick]", file=sys.stderr)
        raise SystemExit(2)
    asyncio.run(_cli(cli_mode))
