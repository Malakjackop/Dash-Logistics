@echo off
cd /d "%~dp0"
echo Starting Dash Logistics dashboard...
echo Keep this window open while using the dashboard.
echo If port 8000 is already in use, close the older dashboard server window first.
py -3 server.py --host 127.0.0.1 --port 8000
if errorlevel 1 python server.py --host 127.0.0.1 --port 8000
pause
