@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0"
if errorlevel 1 exit /b 1

echo 本脚本从数据库刷新看板，生成并发布综合看板。
echo.

echo [1/3] 检查依赖...
if not exist node_modules (
  echo 未检测到 node_modules，开始安装依赖...
  call npm.cmd ci
  if errorlevel 1 goto :fail
)

echo [2/3] 刷新并发布综合看板...
node scripts\refresh_and_publish_dashboard.mjs
if errorlevel 1 goto :fail

echo [3/3] 已核验线上看板更新。
echo https://cf431.github.io/hunan_dashboards-1/
popd
pause
exit /b 0

:fail
echo 刷新或发布未完成，请检查终端输出。
popd
pause
exit /b 1
