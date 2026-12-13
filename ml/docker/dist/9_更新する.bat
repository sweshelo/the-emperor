@echo off
chcp 65001 >nul
cd /d "%~dp0"
docker info >nul 2>&1
if errorlevel 1 (
  echo Docker Desktop が起動していません。Docker Desktop を起動してから、もう一度ダブルクリックしてください。
  pause
  exit /b 1
)
echo 最新版をダウンロードしています...
docker compose --profile train pull
if errorlevel 1 (
  echo ダウンロードに失敗しました。この画面の写真を開発者に送ってください。
  pause
  exit /b 1
)
rem 動いているものだけ新しい版で起動し直す（学習中なら、ここまでの続きから再開する）
for /f %%i in ('docker compose ps -q trainer') do set TRAINING=1
docker compose up -d server web launcher
if defined TRAINING docker compose --profile train up -d trainer
echo.
echo 更新しました。
pause
