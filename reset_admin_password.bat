@echo off
cd /d "%~dp0"
py -3 reset_admin_password.py
if errorlevel 1 python reset_admin_password.py
pause
