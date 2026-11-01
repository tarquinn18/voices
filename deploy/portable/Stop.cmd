@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Control.ps1" -Action Stop
if errorlevel 1 echo Не удалось остановить сервер. Скопируйте сообщение об ошибке.
pause
