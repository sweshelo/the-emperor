@echo off
chcp 65001 >nul
cd /d "%~dp0"
docker info >nul 2>&1
if errorlevel 1 (
  echo Docker Desktop が起動していません。Docker Desktop を起動してから、もう一度ダブルクリックしてください。
  pause
  exit /b 1
)
echo 対戦の準備をしています（初回はダウンロードに数分かかります）...
docker compose up -d server web launcher
if errorlevel 1 (
  echo 起動に失敗しました。この画面の写真を開発者に送ってください。
  pause
  exit /b 1
)
timeout /t 5 /nobreak >nul
start "" http://localhost:8080
echo.
echo ブラウザで http://localhost:8080 を開きました。開かないときはこのアドレスを入力してください。
echo この画面は閉じて大丈夫です。
pause
