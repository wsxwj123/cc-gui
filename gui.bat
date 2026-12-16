@echo off
REM Claude GUI launcher (Windows). Double-click to start; close the window to stop.
REM If the server process exits for any reason, the loop below relaunches it.
setlocal
cd /d "%~dp0"

REM First run: install dependencies if missing (root + client). Without the
REM client deps, the build would pull a stray vite from the npx cache whose
REM native binding can fail to load.
if not exist "node_modules" (
  echo [gui] installing dependencies ^(first run, may take a few minutes^)...
  call npm install || exit /b 1
)
if not exist "client\node_modules" (
  echo [gui] installing client dependencies...
  call npm --prefix client install || exit /b 1
)

REM Fail early with a clear hint if this node can't load native modules.
node scripts/check-node.cjs || exit /b 1

REM Build the frontend once if it hasn't been built yet.
if not exist "client\dist" (
  echo [gui] building frontend ^(first run^)...
  call npm run build:local || exit /b 1
)

echo [gui] starting (close this window to stop)...
set CGUI_OPEN_BROWSER=1
REM A server that dies within 30s with a non-zero code (port taken by another
REM program, startup crash) is retried with a doubling delay capped at 30s. A
REM clean exit (code 0: the in-app "restart" button, or the server shutting
REM down on Ctrl-C) or a server that had been running for 30s+ resets it to 1s.
REM Times come from node rather than the TIME variable, so the locale's time
REM format doesn't matter; if they can't be read, wait 1s. The wait runs in
REM node too: "timeout" fails at once when stdin is redirected (e.g. Git Bash).
set CGUI_DELAY=1
:loop
set CGUI_STARTED=
for /f %%t in ('node -p "Date.now()"') do set CGUI_STARTED=%%t
set CGUI_WATCHDOG=1
set NODE_ENV=production
node server/index.js
set CGUI_CODE=%ERRORLEVEL%
set CGUI_OPEN_BROWSER=0
set CGUI_RAN=?
if defined CGUI_STARTED for /f %%r in ('node -p "Math.floor((Date.now()-process.argv[1])/1000)" %CGUI_STARTED%') do set CGUI_RAN=%%r
set CGUI_QUICK=0
if not "%CGUI_CODE%"=="0" if not "%CGUI_RAN%"=="?" if %CGUI_RAN% LSS 30 set CGUI_QUICK=1
if "%CGUI_QUICK%"=="0" set CGUI_DELAY=1
echo [gui] server exited (code %CGUI_CODE% after %CGUI_RAN%s) - relaunching in %CGUI_DELAY%s...
node -e "setTimeout(function(){},process.argv[1]*1000)" %CGUI_DELAY%
if "%CGUI_QUICK%"=="1" set /a CGUI_DELAY*=2
if %CGUI_DELAY% GTR 30 set CGUI_DELAY=30
goto loop
