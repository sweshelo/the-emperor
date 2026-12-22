@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "seed\latest.pt" if not exist "runs\bc-v3\latest.pt" (
  echo 開始用モデル seed\latest.pt がありません。配布 ZIP をすべて展開してください。
  pause
  exit /b 1
)
docker info >nul 2>&1
if errorlevel 1 (
  echo Docker Desktop が起動していません。Docker Desktop を起動してから、もう一度ダブルクリックしてください。
  pause
  exit /b 1
)
echo 学習を始めます（初回はダウンロードに数分かかります）...
docker compose --profile train up -d
if errorlevel 1 (
  echo 起動に失敗しました。この画面の写真を開発者に送ってください。
  pause
  exit /b 1
)
timeout /t 5 /nobreak >nul
start "" http://localhost:8080
echo.
echo 学習は裏で続きます。この画面は閉じて大丈夫です。
echo 進み具合は http://localhost:8080 の「学習の様子」で見られます。
echo PC を再起動しても、Docker Desktop が起動すれば続きから再開します。
pause
