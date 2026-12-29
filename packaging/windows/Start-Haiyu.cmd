@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_EXTRA_CA_CERTS="
set "NODE_COMPILE_CACHE="
set "OPENSSL_CONF="
set "NO_BROWSER="
if "%~1"=="--no-browser" set "NO_BROWSER=--no-browser"
if not exist "runtime\node\node.exe" (
  echo Extract the entire Windows ZIP before starting Haiyu.
  goto failed
)
"runtime\node\node.exe" "packaging\windows\launcher.js" research %NO_BROWSER%
if errorlevel 1 goto failed
popd
exit /b 0
:failed
if not defined NO_BROWSER pause
popd
exit /b 1
