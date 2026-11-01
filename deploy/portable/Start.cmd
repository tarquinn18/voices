@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Control.ps1" -Action Start
if errorlevel 1 echo Не удалось запустить сервер. Скопируйте сообщение об ошибке.
pause
