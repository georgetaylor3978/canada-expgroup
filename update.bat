@echo off
pushd "%~dp0"
echo =======================================================
echo    Canada ExpGroup -- Data Update ^& GitHub Push
echo =======================================================
echo.

echo 0. Syncing latest changes from GitHub...
git pull --rebase --autostash
echo.

if "%~1"=="" (
    echo 1. Fetching API data and rebuilding data.js from MapDeptGroup.xlsx...
    node update-data.js
) else (
    echo 1. Reading "%~nx1" and rebuilding data.js from MapDeptGroup.xlsx...
    node update-data.js "%~1"
)
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Data build failed! Nothing was committed or pushed.
    popd
    pause
    exit /b %errorlevel%
)
echo.

echo 2. Checking for changes...
git status -s
echo.

echo 3. Staging changes...
git add data.js MapDeptGroup.xlsx index.html index.css app.js update-data.js update.bat .github
echo.

echo 4. Committing changes...
git commit -m "Auto-update: Refresh expenditure data and department map"
if %errorlevel% neq 0 (
    echo.
    echo [INFO] No changes to commit -- everything is already up to date.
    popd
    pause
    exit /b 0
)
echo.

echo 5. Pushing to GitHub...
git push
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Push failed! Check your internet connection or git permissions.
    popd
    pause
    exit /b %errorlevel%
)

echo.
echo [OK] ALL DONE! The data has been refreshed and pushed.
echo      It may take 1-2 minutes for GitHub Pages to reflect the changes.
echo.
popd
pause