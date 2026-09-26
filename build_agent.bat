@echo off
REM ===========================================================================
REM DEBABRATA — Desktop Agent build script
REM ---------------------------------------------------------------------------
REM Builds debabrata-agent.exe from desktop_agent.spec.
REM
REM This exists because "pip install -r requirements.txt" and "pyinstaller"
REM MUST run under the exact same Python interpreter — PyInstaller can only
REM bundle packages it can find in its own environment. Running them with two
REM different Python installs (e.g. one via a PATH shim, another via a direct
REM path) produces a build that "succeeds" but is silently missing packages,
REM which then only shows up later as "ModuleNotFoundError: No module named
REM 'fastapi'" the first time someone runs the frozen exe. This script pins
REM both steps to one interpreter, plus the --distpath agent_dist flag that
REM electron/main.cjs and electron-builder.yml both expect (PyInstaller's
REM default output folder is "dist", not "agent_dist", and nothing else in
REM the project sets this — it must be passed on the command line).
REM ===========================================================================

chcp 65001 >nul
title DEBABRATA Agent Builder
color 0B

set "PROJECT_DIR=%~dp0"
cd /d "%PROJECT_DIR%"

REM --- Resolve a Python interpreter: prefer PATH, hardcoded path as last resort ---
where python >nul 2>&1
if errorlevel 1 (
    set "PYTHON_EXE=C:\Users\MSI\AppData\Local\Programs\Python\Python311\python.exe"
) else (
    for /f "delims=" %%P in ('where python') do (
        set "PYTHON_EXE=%%P"
        goto :pyfound
    )
)
:pyfound
if not exist "%PYTHON_EXE%" (
    echo.
    echo [ERROR] Could not find a Python install ^(checked PATH and the usual
    echo fallback location^). Install Python 3.11+ and make sure it's on PATH,
    echo or edit PYTHON_EXE near the top of this script to point at your
    echo python.exe directly.
    echo.
    pause
    exit /b 1
)

echo ============================================================
echo            DEBABRATA DESKTOP AGENT — BUILD .EXE
echo ============================================================
echo   Interpreter: %PYTHON_EXE%
echo ============================================================
echo.

echo [1/3] Installing agent dependencies...
"%PYTHON_EXE%" -m pip install -r desktop_agent\requirements.txt
if errorlevel 1 goto :builderror

echo.
echo [2/3] Installing PyInstaller into the same environment...
"%PYTHON_EXE%" -m pip install pyinstaller
if errorlevel 1 goto :builderror

echo.
echo [3/3] Building debabrata-agent.exe...
"%PYTHON_EXE%" -m PyInstaller desktop_agent.spec --noconfirm --distpath agent_dist
if errorlevel 1 goto :builderror

echo.
echo ============================================================
echo   Build complete:
echo   %PROJECT_DIR%agent_dist\debabrata-agent\debabrata-agent.exe
echo.
echo   "npm run electron" ^(or "npm run app"/"npm run dist"^) picks this
echo   up automatically -- electron/main.cjs looks for it at that
echo   exact path. Plain "npm run dev" does not use it at all, since
echo   that runs the bare server without Electron.
echo ============================================================
echo.
pause
exit /b 0

:builderror
echo.
echo ============================================================
echo   BUILD FAILED — see the error above for what's missing.
echo ============================================================
echo.
pause
exit /b 1
