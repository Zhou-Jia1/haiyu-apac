@echo off
setlocal
pushd "%~dp0" || exit /b 1
if not exist "node_modules\better-sqlite3" (
  echo Install dependencies first: npm ci
  popd
  pause
  exit /b 1
)
echo Haiyu APAC demo: http://127.0.0.1:3188/
echo Use Ctrl+C to stop the demo.
call npm.cmd start
set "HaiyuExit=%errorlevel%"
popd
if not "%HaiyuExit%"=="0" pause
exit /b %HaiyuExit%
