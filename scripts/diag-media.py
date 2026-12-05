# 临时诊断：查 memory.db 的媒体资产表（用后即删）
import sqlite3

con = sqlite3.connect(r"C:\memory-mcp\state\data\memory.db")
tabs = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")]
print("tables:", tabs)
media_tabs = [t for t in tabs if "media" in t.lower()]
for t in media_tabs:
    cols = [c[1] for c in con.execute(f"PRAGMA table_info({t})")]
    print(f"\n== {t} cols: {cols}")
    rows = con.execute(f"SELECT * FROM {t} ORDER BY rowid DESC LIMIT 4").fetchall()
    for r in rows:
        print("  ", str(r)[:220])
# 目标资产
for t in media_tabs:
    try:
        hit = con.execute(f"SELECT * FROM {t} WHERE id LIKE '%d20a5b52ae56%'").fetchall()
        print(f"\n{t} 查 d20a5b52ae56:", str(hit)[:400] if hit else "无记录")
    except Exception as e:
        print(f"{t} 查询失败: {e}")
