@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 学習を止めます（ここまでの結果は残ります。次に「2_学習を始める」で続きから再開します）...
docker compose --profile train stop trainer
echo.
echo 止めました。対戦はそのまま続けられます。
pause
