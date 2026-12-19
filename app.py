"""
FunPay Analytics -- FastAPI backend.

Эндпоинты:
    GET  /api/analytics?demo=false&period=all   -- агрегированная аналитика продаж
    POST /api/sync                               -- запуск фоновой синхронизации с FunPay
    GET  /api/sync/status                        -- прогресс синхронизации
    GET  /api/health                             -- проверка живости
"""
import asyncio
import logging
import os
import random
from collections import defaultdict
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from database import (
    clear_orders,
    get_all_orders,
    get_latest_order_id,
    init_db,
    save_orders,
)
from parser import FunPayParser, SyncProgress

load_dotenv()

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("funpay.app")

app = FastAPI(title="FunPay Analytics API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Глобальное состояние синхронизации (один процесс uvicorn)
_sync_progress = SyncProgress()
_sync_task: Optional[asyncio.Task] = None

PERIOD_DAYS = {
    "all": None,
    "30d": 30,
    "90d": 90,
    "365d": 365,
}


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

# Подключаем каталог статики ДО маршрута "/", но только если он существует
# (mount требует существующей директории на момент импорта).
if os.path.isdir(STATIC_DIR):
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.on_event("startup")
def _startup() -> None:
    init_db()


def verify_access(
    x_tg_init_data: Optional[str] = Header(None, alias="X-Tg-Init-Data"),
    tg_id: Optional[str] = Query(None, description="Telegram User ID"),
) -> None:
    allowed_id = os.getenv("ALLOWED_TG_ID", "").strip()
    if not allowed_id:
        return  # Локальный режим без ограничений

    if tg_id and str(tg_id).strip() == allowed_id:
        return

    if x_tg_init_data:
        try:
            from urllib.parse import parse_qs
            parsed = parse_qs(x_tg_init_data)
            user_json_str = parsed.get("user", [None])[0]
            if user_json_str:
                import json
                user_data = json.loads(user_json_str)
                if str(user_data.get("id")) == allowed_id:
                    return
            if str(parsed.get("id", [None])[0]) == allowed_id:
                return
        except Exception:
            pass
        if allowed_id in x_tg_init_data:
            import re
            m = re.search(r'"id"\s*:\s*(\d+)', x_tg_init_data)
            if m and m.group(1) == allowed_id:
                return

    raise HTTPException(status_code=403, detail="Access denied: unauthorized Telegram User ID")


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    """Фронтенд сервиса (одностраничное приложение)."""
    index_path = os.path.join(STATIC_DIR, "index.html")
    if not os.path.isfile(index_path):
        raise HTTPException(status_code=404, detail="static/index.html не найден")
    return FileResponse(index_path, media_type="text/html")


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    """Отдаёт SVG-иконку из static/, иначе 204 No Content."""
    path = os.path.join(STATIC_DIR, "favicon.svg")
    if os.path.isfile(path):
        return FileResponse(path, media_type="image/svg+xml")
    return Response(status_code=204)


@app.get("/api/health")
def health() -> Dict[str, str]:
    return {"status": "ok"}


# --------------------------------------------------------------------------- #
#                               Демо-данные                                   #
# --------------------------------------------------------------------------- #
DEMO_GAMES = {
    "Honkai: Star Rail": {
        "category": "Донат и пополнение",
        "lots": [
            ("Oneiric Shards x6480", 5990.0, 0.35),
            ("Oneiric Shards x3280", 2990.0, 0.45),
            ("Oneiric Shards x980", 990.0, 0.20),
        ],
    },
    "Dota 2": {
        "category": "Предметы",
        "lots": [
            ("Arcana предмет (деливери)", 2490.0, 0.30),
            ("Immortal Treasure пачка x10", 490.0, 0.50),
            ("Mithrill / боссы", 1490.0, 0.20),
        ],
    },
    "Genshin Impact": {
        "category": "Донат и пополнение",
        "lots": [
            ("Crystal x6480", 5990.0, 0.30),
            ("Crystal x3280", 2990.0, 0.40),
            ("Благословение полой луны", 590.0, 0.30),
        ],
    },
    "Brawl Stars": {
        "category": "Донат и пополнение",
        "lots": [
            ("Gems x2000", 2490.0, 0.35),
            ("Gems x950", 1190.0, 0.45),
            ("Brawl Pass", 690.0, 0.20),
        ],
    },
    "Roblox": {
        "category": "Донат и пополнение",
        "lots": [
            ("Robux x1700", 1490.0, 0.35),
            ("Robux x800", 790.0, 0.45),
            ("Robux x400", 390.0, 0.20),
        ],
    },
}

_game_weights = {
    "Honkai: Star Rail": 0.26,
    "Dota 2": 0.22,
    "Genshin Impact": 0.24,
    "Brawl Stars": 0.16,
    "Roblox": 0.12,
}
_game_totals = {
    "Honkai: Star Rail": 8.0,
    "Dota 2": 6.5,
    "Genshin Impact": 9.0,
    "Brawl Stars": 5.0,
    "Roblox": 7.0,
}


def generate_demo_orders(count: int = 500) -> List[Dict[str, Any]]:
    """Генерирует правдоподобный набор обезличенных заказов за последний год."""
    rng = random.Random(42)
    now = datetime.now()
    orders: List[Dict[str, Any]] = []
    games = list(_game_weights.keys())
    weights = [_game_weights[g] for g in games]

    for i in range(count):
        game = rng.choices(games, weights=weights, k=1)[0]
        info = DEMO_GAMES[game]
        lot_title, base_price, lot_probability = rng.choices(
            info["lots"], weights=[p for _, _, p in info["lots"]], k=1
        )[0]

        # Распределение дат: больше в последние месяцы (растущий тренд)
        days_ago = int(rng.betavariate(2, 3) * 365)
        created = now - timedelta(days=days_ago, hours=rng.randint(0, 23), minutes=rng.randint(0, 59))

        # Статусы: ~88% completed, ~7% refunded, остальное paid (недавние)
        r = rng.random()
        if r < 0.88:
            status = "completed"
        elif r < 0.95:
            status = "refunded"
        else:
            status = "paid"
        # Активные заказы -- только в последние дни
        if status == "paid" and days_ago > 10:
            status = "completed"

        # Небольшой разброс цены (скидки/наценки)
        price = round(base_price * rng.choice([0.9, 0.95, 1.0, 1.0, 1.05, 1.1]), 2)

        orders.append({
            "order_id": f"DEMO-{100000 + i}",
            "created_at": created.strftime("%Y-%m-%d %H:%M:%S"),
            "game": game,
            "category": info["category"],
            "title": lot_title,
            "buyer": f"buyer_{rng.randint(1000, 9999)}",
            "status": status,
            "price": price,
        })

    orders.sort(key=lambda o: o["created_at"], reverse=True)
    return orders


# --------------------------------------------------------------------------- #
#                              Аналитика                                      #
# --------------------------------------------------------------------------- #
def compute_analytics(orders: List[Dict[str, Any]], period: str) -> Dict[str, Any]:
    days = PERIOD_DAYS[period]
    if days is not None:
        cutoff = datetime.now() - timedelta(days=days)
        orders = [o for o in orders if o.get("created_at") and datetime.strptime(o["created_at"], "%Y-%m-%d %H:%M:%S") >= cutoff]

    completed = [o for o in orders if o["status"] == "completed"]
    refunded = [o for o in orders if o["status"] == "refunded"]
    paid = [o for o in orders if o["status"] == "paid"]

    revenue = sum(o["price"] for o in completed)
    completed_count = len(completed)
    avg_check = round(revenue / completed_count, 2) if completed_count else 0.0
    total_count = len(orders)

    summary = {
        "total_revenue": round(revenue, 2),
        "completed_orders": completed_count,
        "avg_check": avg_check,
        "refunded_orders": len(refunded),
        "refund_rate": round(len(refunded) / total_count * 100, 2) if total_count else 0.0,
        "active_orders": len(paid),
        "total_orders": total_count,
    }

    # by_month
    months: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {"revenue": 0.0, "orders": 0, "completed": 0, "refunded": 0}
    )
    for o in orders:
        created = o.get("created_at") or ""
        if not created:
            continue
        month = created[:7]
        months[month]["orders"] += 1
        if o["status"] == "completed":
            months[month]["revenue"] += o["price"]
            months[month]["completed"] += 1
        elif o["status"] == "refunded":
            months[month]["refunded"] += 1
    by_month = [
        {
            "month": m,
            "revenue": round(v["revenue"], 2),
            "orders": v["orders"],
            "completed": v["completed"],
            "refunded": v["refunded"],
        }
        for m, v in sorted(months.items())
    ]

    # Годовые срезы для вкладки «Итоги года» (Wrapped): строятся из тех же заказов,
    # что попали в выбранный период (ничего не досчитывается «на глазок» на фронтенде).
    year_orders: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for o in orders:
        created = o.get("created_at") or ""
        if created:
            year_orders[created[:4]].append(o)

    by_year: Dict[str, Dict[str, Any]] = {}
    for yr, yorders in sorted(year_orders.items()):
        y_completed = [o for o in yorders if o["status"] == "completed"]
        y_refunded = [o for o in yorders if o["status"] == "refunded"]
        y_revenue = sum(o["price"] for o in y_completed)

        y_months: Dict[str, float] = defaultdict(float)
        for o in y_completed:
            y_months[o["created_at"][:7]] += o["price"]
        top_month = None
        if y_months:
            m_key, m_rev = max(y_months.items(), key=lambda kv: (kv[1], kv[0]))
            m_orders = sum(1 for o in yorders if (o.get("created_at") or "")[:7] == m_key)
            top_month = {"month": m_key, "revenue": round(m_rev, 2), "orders": m_orders}

        y_games: Dict[str, Dict[str, Any]] = defaultdict(lambda: {"revenue": 0.0, "sales": 0})
        for o in y_completed:
            y_games[o["game"]]["revenue"] += o["price"]
            y_games[o["game"]]["sales"] += 1
        top_game = None
        if y_games:
            g_name, g_val = max(y_games.items(), key=lambda kv: (kv[1]["revenue"], kv[0]))
            top_game = {
                "game": g_name,
                "revenue": round(g_val["revenue"], 2),
                "sales": g_val["sales"],
                "share": round(g_val["revenue"] / y_revenue * 100, 2) if y_revenue else 0.0,
            }

        y_cats: Dict[str, Dict[str, Any]] = defaultdict(lambda: {"revenue": 0.0, "sales": 0})
        for o in y_completed:
            cat = o.get("category") or o["game"]
            y_cats[cat]["revenue"] += o["price"]
            y_cats[cat]["sales"] += 1
        top_category = None
        if y_cats:
            c_name, c_val = max(y_cats.items(), key=lambda kv: (kv[1]["revenue"], kv[0]))
            top_category = {
                "category": c_name,
                "revenue": round(c_val["revenue"], 2),
                "sales": c_val["sales"],
                "share": round(c_val["revenue"] / y_revenue * 100, 2) if y_revenue else 0.0,
            }

        y_max = max(y_completed, key=lambda o: o["price"]) if y_completed else None
        by_year[yr] = {
            "year": yr,
            "revenue": round(y_revenue, 2),
            "total_orders": len(yorders),
            "completed_orders": len(y_completed),
            "refunded_orders": len(y_refunded),
            "active_orders": sum(1 for o in yorders if o["status"] == "paid"),
            "success_rate": round(len(y_completed) / len(yorders) * 100, 2) if yorders else 0.0,
            "avg_check": round(y_revenue / len(y_completed), 2) if y_completed else 0.0,
            "top_game": top_game,
            "top_month": top_month,
            "top_category": top_category,
            "max_order": {
                "order_id": y_max["order_id"],
                "title": y_max["title"],
                "game": y_max["game"],
                "category": y_max.get("category", ""),
                "price": round(y_max["price"], 2),
                "created_at": y_max.get("created_at", ""),
            } if y_max else None,
        }

    # by_game
    games: Dict[str, Dict[str, Any]] = defaultdict(lambda: {"revenue": 0.0, "sales": 0, "orders": 0})
    for o in orders:
        g = games[o["game"]]
        g["orders"] += 1
        if o["status"] == "completed":
            g["revenue"] += o["price"]
            g["sales"] += 1
    total_game_revenue = sum(g["revenue"] for g in games.values()) or 0.0
    by_game = sorted(
        (
            {
                "game": name,
                "revenue": round(g["revenue"], 2),
                "sales": g["sales"],
                "orders": g["orders"],
                "share": round(g["revenue"] / total_game_revenue * 100, 2) if total_game_revenue else 0.0,
            }
            for name, g in games.items()
        ),
        key=lambda x: x["revenue"],
        reverse=True,
    )

    # top_lots
    lots: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {"revenue": 0.0, "sales": 0, "game": "", "category": ""}
    )
    for o in orders:
        lot = lots[o["title"]]
        lot["game"] = o["game"]
        lot["category"] = o["category"]
        if o["status"] == "completed":
            lot["revenue"] += o["price"]
            lot["sales"] += 1
    top_lots = sorted(
        (
            {
                "title": title,
                "game": v["game"],
                "category": v["category"],
                "revenue": round(v["revenue"], 2),
                "sales": v["sales"],
            }
            for title, v in lots.items()
        ),
        key=lambda x: (-x["revenue"], -x["sales"]),
    )[:10]

    # Самый дорогой единичный завершённый заказ за период
    max_order = None
    if completed:
        top = max(completed, key=lambda o: (o["price"], o["created_at"]))
        max_order = {
            "order_id": top["order_id"],
            "title": top["title"],
            "game": top["game"],
            "category": top.get("category", ""),
            "price": round(top["price"], 2),
            "created_at": top.get("created_at", ""),
        }

    # Активный год для Wrapped: текущий, если в нём есть данные, иначе самый свежий
    current_year = str(datetime.now().year)
    if current_year in by_year:
        active_year = current_year
    elif by_year:
        active_year = max(by_year)
    else:
        active_year = current_year

    return {
        "period": period,
        "summary": summary,
        "by_month": by_month,
        "by_game": by_game,
        "top_lots": top_lots,
        "max_order": max_order,
        "years": sorted(by_year.keys(), reverse=True),
        "active_year": active_year,
        "by_year": by_year,
    }


@app.get("/api/analytics")
def analytics(
    demo: bool = Query(False, description="Использовать сгенерированный демо-набор (~500 заказов)"),
    period: str = Query("all", description="Период: all, 30d, 90d, 365d"),
    x_tg_init_data: Optional[str] = Header(None, alias="X-Tg-Init-Data"),
    tg_id: Optional[str] = Query(None, description="Telegram User ID"),
) -> Dict[str, Any]:
    if not demo:
        verify_access(x_tg_init_data=x_tg_init_data, tg_id=tg_id)

    if period not in PERIOD_DAYS:
        raise HTTPException(status_code=400, detail=f"Неизвестный период '{period}'. Доступны: {', '.join(PERIOD_DAYS)}")

    if demo:
        orders = generate_demo_orders(500)
        result = compute_analytics(orders, period)
        result["demo"] = True
        return result

    try:
        orders = get_all_orders()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"Ошибка чтения базы: {exc}") from exc

    result = compute_analytics(orders, period)
    result["demo"] = False
    return result


# --------------------------------------------------------------------------- #
#                              Синхронизация                                  #
# --------------------------------------------------------------------------- #
async def _run_sync(mode: str) -> None:
    global _sync_progress
    _sync_progress.state = "running"
    _sync_progress.mode = mode
    _sync_progress.started_at = datetime.now().isoformat(timespec="seconds")
    _sync_progress.finished_at = None
    _sync_progress.error = None

    try:
        stop_id = get_latest_order_id() if mode == "quick" else None
        parser = FunPayParser(golden_key=os.getenv("FUNPAY_GOLDEN_KEY", ""), progress=_sync_progress)
        orders = await parser.run(mode=mode, stop_order_id=stop_id)
        # В БД хранится только основная валюта (₽): учитываем исключительно RUB-заказы,
        # чтобы не суммировать доллары/евро с рублями.
        foreign = [o for o in orders if o.get("currency", "RUB") != "RUB"]
        if foreign:
            _sync_progress.add_log(
                f"Пропущено {len(foreign)} заказов в другой валюте (в отчёте используется только ₽)."
            )
            orders = [o for o in orders if o.get("currency", "RUB") == "RUB"]
        saved = save_orders(orders)
        _sync_progress.orders_saved = saved
        _sync_progress.state = "done"
        _sync_progress.add_log(f"Синхронизация завершена: сохранено/обновлено {saved} заказов.")
    except Exception as exc:  # noqa: BLE001
        _sync_progress.state = "error"
        _sync_progress.error = str(exc)
        _sync_progress.add_log(f"Ошибка: {exc}")
        logger.exception("Ошибка синхронизации")
    finally:
        _sync_progress.finished_at = datetime.now().isoformat(timespec="seconds")


@app.post("/api/sync")
async def start_sync(
    mode: str = Query("quick", description="Режим синхронизации: full | quick"),
    x_tg_init_data: Optional[str] = Header(None, alias="X-Tg-Init-Data"),
    tg_id: Optional[str] = Query(None, description="Telegram User ID"),
) -> Dict[str, Any]:
    verify_access(x_tg_init_data=x_tg_init_data, tg_id=tg_id)
    global _sync_progress, _sync_task
    if mode not in ("full", "quick"):
        raise HTTPException(status_code=400, detail="Параметр mode должен быть 'full' или 'quick'")

    if _sync_task is not None and not _sync_task.done():
        return {
            "status": "already_running",
            "progress": _sync_progress.to_dict(),
        }

    if not os.getenv("FUNPAY_GOLDEN_KEY", "").strip():
        raise HTTPException(
            status_code=400,
            detail="FUNPAY_GOLDEN_KEY не настроен. Добавьте ключ в .env (или используйте demo=true).",
        )

    _sync_progress = SyncProgress()
    _sync_progress.add_log(f"Запуск синхронизации в режиме '{mode}'")
    _sync_task = asyncio.create_task(_run_sync(mode))
    return {"status": "started", "mode": mode, "progress": _sync_progress.to_dict()}


@app.get("/api/sync/status")
def sync_status(
    x_tg_init_data: Optional[str] = Header(None, alias="X-Tg-Init-Data"),
    tg_id: Optional[str] = Query(None, description="Telegram User ID"),
) -> Dict[str, Any]:
    verify_access(x_tg_init_data=x_tg_init_data, tg_id=tg_id)
    return _sync_progress.to_dict()


@app.post("/api/demo/seed")
def seed_demo() -> Dict[str, Any]:
    """Записывает демо-набор в SQLite (полезно для ручной проверки без FunPay)."""
    clear_orders()
    saved = save_orders(generate_demo_orders(500))
    return {"status": "ok", "saved": saved}


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "8080"))
    uvicorn.run("app:app", host="127.0.0.1", port=port, reload=False)
