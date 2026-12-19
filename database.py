import sqlite3
from datetime import datetime
from typing import List, Dict, Any, Optional

DB_NAME = "sales.db"

def get_connection():
    conn = sqlite3.connect(DB_NAME)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS orders (
            order_id TEXT PRIMARY KEY,
            created_at DATETIME NOT NULL,
            game TEXT NOT NULL,
            category TEXT NOT NULL,
            title TEXT NOT NULL,
            buyer TEXT NOT NULL,
            status TEXT NOT NULL,
            price REAL NOT NULL
        )
    """)
    conn.commit()
    conn.close()

def save_orders(orders: List[Dict[str, Any]]) -> int:
    """Сохраняет или обновляет список заказов в базе данных. Возвращает количество новых/обновленных записей."""
    conn = get_connection()
    cursor = conn.cursor()
    count = 0
    for order in orders:
        cursor.execute("""
            INSERT INTO orders (order_id, created_at, game, category, title, buyer, status, price)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(order_id) DO UPDATE SET
                status = excluded.status,
                price = excluded.price,
                title = excluded.title,
                game = excluded.game,
                category = excluded.category,
                buyer = excluded.buyer
        """, (
            order["order_id"],
            order["created_at"],
            order["game"],
            order["category"],
            order["title"],
            order["buyer"],
            order["status"],
            order["price"]
        ))
        count += 1
    conn.commit()
    conn.close()
    return count

def get_all_orders() -> List[Dict[str, Any]]:
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM orders ORDER BY created_at DESC")
    rows = [dict(row) for row in cursor.fetchall()]
    conn.close()
    return rows

def get_latest_order_id() -> Optional[str]:
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT order_id FROM orders ORDER BY created_at DESC LIMIT 1")
    row = cursor.fetchone()
    conn.close()
    return row["order_id"] if row else None

def clear_orders():
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM orders")
    conn.commit()
    conn.close()
