import argparse
import json
import sqlite3
from collections.abc import Iterator
from contextlib import closing
from pathlib import Path


DEFAULT_DATA_DIR = Path(__file__).resolve().parent / "Data"
COMMENT_FIELDS = ("spaceUrl", "username", "content")


def read_comments(path: Path) -> Iterator[tuple[str, str, str]]:
    try:
        with path.open(encoding="utf-8-sig") as file:
            records = json.load(file)
    except json.JSONDecodeError as error:
        raise ValueError(
            f"{path} 第 {error.lineno} 行、第 {error.colno} 列的 JSON 无效"
        ) from error
    except UnicodeError as error:
        raise ValueError(f"{path} 无法按 UTF-8 解码") from error

    if not isinstance(records, list):
        raise ValueError(f"{path} 的顶层必须是评论数组")

    for row, record in enumerate(records, start=1):
        if not isinstance(record, dict):
            raise ValueError(f"{path} 第 {row} 条记录必须是对象")
        for field in COMMENT_FIELDS:
            if not isinstance(record.get(field), str):
                raise ValueError(f"{path} 第 {row} 条记录的 {field} 必须是字符串")

        yield record["spaceUrl"], record["username"], record["content"]


def ensure_comments_table(connection: sqlite3.Connection, *, create: bool) -> None:
    columns = {column[1] for column in connection.execute("PRAGMA table_info(comments)")}
    if not columns and not create:
        raise ValueError("数据库中没有 comments 表")

    migrate = columns == {"source_file", "source_row", "space_url", "username", "content"}
    if migrate:
        connection.execute("ALTER TABLE comments RENAME TO comments_legacy")

    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS comments (
            space_url TEXT NOT NULL,
            username TEXT NOT NULL,
            content TEXT NOT NULL
        )
        """
    )

    if migrate:
        connection.execute(
            """
            INSERT INTO comments (rowid, space_url, username, content)
            SELECT rowid, space_url, username, content
            FROM comments_legacy
            """
        )
        connection.execute("DROP TABLE comments_legacy")


def import_comments(data_dir: Path, connection: sqlite3.Connection) -> tuple[int, int]:
    if not data_dir.is_dir():
        raise ValueError(f"找不到数据目录 {data_dir}")

    files = sorted(path for path in data_dir.glob("*.json") if path.is_file())
    if not files:
        raise ValueError(f"{data_dir} 中没有 JSON 文件")

    imported = 0
    for path in files:
        cursor = connection.executemany(
            """
            INSERT INTO comments (space_url, username, content)
            VALUES (?, ?, ?)
            """,
            read_comments(path),
        )
        imported += cursor.rowcount

    return len(files), imported


def deduplicate_comments(connection: sqlite3.Connection) -> int:
    cursor = connection.execute(
        """
        DELETE FROM comments
        WHERE rowid NOT IN (
            SELECT MIN(rowid)
            FROM comments
            GROUP BY space_url, username, content
        )
        """
    )
    return cursor.rowcount


def main() -> None:
    parser = argparse.ArgumentParser(
        description="将 B 站评论 JSON 追加到 SQLite，或对已有评论去重。"
    )
    parser.add_argument(
        "-D", "--deduplicate", action="store_true", help="仅按空间链接、用户名和正文去重"
    )
    parser.add_argument(
        "--data-dir", type=Path, default=DEFAULT_DATA_DIR, help="JSON 目录（默认项目下的 Data）"
    )
    parser.add_argument(
        "--db", type=Path, help="SQLite 数据库路径（默认写入数据目录下的 comments.sqlite3）"
    )
    args = parser.parse_args()
    database = args.db if args.db is not None else args.data_dir / "comments.sqlite3"

    mode = "去重" if args.deduplicate else "导入"
    try:
        database_uri = database.resolve().as_uri()
        access = "rw" if args.deduplicate else "rwc"
        with (
            closing(sqlite3.connect(f"{database_uri}?mode={access}", uri=True)) as connection,
            connection,
        ):
            connection.execute("BEGIN IMMEDIATE")
            ensure_comments_table(connection, create=not args.deduplicate)
            if args.deduplicate:
                removed = deduplicate_comments(connection)
                result = f"已删除 {removed} 条重复评论。"
            else:
                files, imported = import_comments(args.data_dir, connection)
                result = f"已追加 {files} 个文件，共 {imported} 条评论。"
            total = connection.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"{mode}失败：{error}\n")

    print(f"{result}数据库中现有 {total} 条。")
    print(f"数据库：{database.resolve()}")


if __name__ == "__main__":
    main()
