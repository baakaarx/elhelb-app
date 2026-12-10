@echo off
chcp 65001 >nul
REM ===========================================================================
REM  الهلب — نسخة تجربة على اللاب والتليفون (ويندوز)
REM  دبل كليك على الملف ده من جوه مجلد المشروع.
REM ===========================================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Elhelp - test server

echo.
echo  ==============================================
echo   الهلب - سيرفر التجربة
echo  ==============================================
echo.

REM ---------- ١. Node ----------
where node >nul 2>nul
if errorlevel 1 (
  echo  [X] Node.js مش متثبت.
  echo.
  echo      نزّله من:  https://nodejs.org
  echo      اختار LTS. بعد التثبيت شغّل الملف ده تاني.
  echo.
  start https://nodejs.org
  pause
  exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo  [OK] Node %NODEVER%

REM ---------- ٢. IP ----------
set MYIP=
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do (
  set CAND=%%a
  set CAND=!CAND: =!
  if not defined MYIP set MYIP=!CAND!
)
if not defined MYIP set MYIP=127.0.0.1
echo  [OK] IP: %MYIP%

REM ---------- ٣. التبعيات ----------
if not exist "node_modules" (
  echo.
  echo  [..] بثبّت التبعيات - أول مرة بس، ~٥ دقايق
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo  [X] التثبيت فشل. اتأكد إن فيه إنترنت.
    pause
    exit /b 1
  )
  echo  [OK] التبعيات اتثبتت
) else (
  echo  [OK] التبعيات موجودة
)

REM ---------- ٤. البناء ----------
if not exist "dashboard\dist\index.html" (
  echo.
  echo  [..] ببني - ~٣٠ ثانية
  call npm run build
  if errorlevel 1 (
    echo  [X] البناء فشل.
    pause
    exit /b 1
  )
  echo  [OK] البناء خلص
) else (
  echo  [OK] البناء موجود
)

REM ---------- ٥. الإعداد ----------
> server\.env echo NODE_ENV=development
>> server\.env echo PORT=3000
>> server\.env echo DB_PATH=./data/elhelp-test.db
>> server\.env echo ADMIN_EMAIL=admin@test.local
>> server\.env echo ADMIN_PASSWORD=AdminPassword1234
>> server\.env echo ALLOWED_ORIGINS=http://%MYIP%:3000
>> server\.env echo TIMEZONE=Africa/Cairo
>> server\.env echo HOST=0.0.0.0
>> server\.env echo TRUST_PROXY=false
>> server\.env echo RETENTION_DAYS=365
>> server\.env echo STALE_GPS_MINUTES=10
>> server\.env echo IDLE_REASON_MINUTES=60
echo  [OK] الإعداد جاهز

if not exist "server\data" mkdir "server\data"

echo.
echo  ==============================================
echo.
echo    على اللاب:      http://%MYIP%:3000
echo    على التليفون:   http://%MYIP%:3000/app/
echo.
echo    مدير:     admin@test.local
echo              AdminPassword1234
echo.
echo    مهندس:    اعمله من اللوحة
echo              المهندسين  ^<-  أضف
echo.
echo  ==============================================
echo.
echo   سيب الشاشة دي مفتوحة.
echo   للإيقاف: Ctrl+C
echo.

node server\dist\index.js

echo.
echo  السيرفر وقف. اضغط أي زرار للخروج.
pause >nul
