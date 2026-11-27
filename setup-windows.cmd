@echo off
cd /d "%~dp0"
where node >nul 2>&1 || (echo Install Node.js 22.12 or later first. & pause & exit /b 1)
where git >nul 2>&1 || (echo Install Git for Windows first. & pause & exit /b 1)
if not exist vendor mkdir vendor
if not exist vendor\sign-in-with-chatgpt-devkit\packages\local\package.json (
 git clone https://github.com/openai/sign-in-with-chatgpt-devkit.git vendor/sign-in-with-chatgpt-devkit || goto fail
)
call npm install || goto fail
call npm run build:siwc || goto fail
call npm run check || goto fail
call npm start
if errorlevel 1 goto fail
exit /b 0
:fail
echo Setup or launch failed. Review the error above.
pause
exit /b 1