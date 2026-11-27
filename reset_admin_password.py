#!/usr/bin/env python3
"""Safely reset an existing Dash Logistics local account password.

Run this from the project folder on the computer that stores data/logistics.sqlite3.
The password is entered interactively and is never printed or stored in this script.
"""
from __future__ import annotations
import getpass
import sqlite3
import sys
from pathlib import Path
import server


def main() -> int:
    server.ensure_db()
    username = input("Account username [admin]: ").strip() or "admin"
    conn = server.connect()
    try:
        user = conn.execute(
            "SELECT id, username, active FROM users WHERE username=? COLLATE NOCASE",
            (username,),
        ).fetchone()
        if not user:
            print(f"No account named '{username}' exists in this database.")
            return 2
        if not user["active"]:
            print("This account is disabled. Ask another Admin to re-enable it first.")
            return 3
        password = getpass.getpass("Enter a new temporary password (10+ characters): ")
        confirm = getpass.getpass("Confirm the new password: ")
        if len(password) < 10:
            print("Password must contain at least 10 characters.")
            return 4
        if password != confirm:
            print("Passwords do not match.")
            return 5
        conn.execute(
            "UPDATE users SET password_hash=?, must_change=1 WHERE id=?",
            (server.hash_password(password), user["id"]),
        )
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user["id"],))
        server.audit(conn, "local-console", "password_reset", user["username"],
                     {"method": "local console", "mustChange": True})
        conn.commit()
        print(f"Password reset successfully for '{user['username']}'.")
        print("Sign in with the new password. The dashboard will ask you to choose a permanent password.")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
