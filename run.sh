#!/usr/bin/env bash
# ============================================================================
#  الهلب — نسخة تجربة على اللاب والتليفون (لينكس / ماك)
#  الاستخدام:   bash run.sh
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

echo
echo " =============================================="
echo "  الهلب - سيرفر التجربة"
echo " =============================================="
echo

# ---------- ١. Node ----------
if ! command -v node >/dev/null 2>&1; then
  echo " [X] Node.js مش متثبت."
  echo "     نزّله من: https://nodejs.org  (اختار LTS)"
  exit 1
fi
echo " [OK] Node $(node -v)"

# ---------- ٢. IP ----------
MYIP="$(ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -z "$MYIP" ] && MYIP="$(ip route get 1.1.1.1 2>/dev/null | awk '{print $7; exit}' || echo 127.0.0.1)"
echo " [OK] IP: $MYIP"

# ---------- ٣. التبعيات ----------
if [ ! -d node_modules ]; then
  echo
  echo " [..] بثبّت التبعيات — أول مرة بس، ~٤ دقايق"
  npm ci --no-audit --no-fund
  echo " [OK] التبعيات اتثبتت"
else
  echo " [OK] التبعيات موجودة"
fi

# ---------- ٤. البناء ----------
if [ ! -f dashboard/dist/index.html ]; then
  echo
  echo " [..] ببني — ~٣٠ ثانية"
  npm run build
  echo " [OK] البناء خلص"
else
  echo " [OK] البناء موجود"
fi

# ---------- ٥. الإعداد ----------
mkdir -p server/data
cat > server/.env <<ENV
NODE_ENV=development
PORT=3000
DB_PATH=./data/elhelp-test.db
ADMIN_EMAIL=admin@test.local
ADMIN_PASSWORD=AdminPassword1234
ALLOWED_ORIGINS=http://$MYIP:3000
TIMEZONE=Africa/Cairo
HOST=0.0.0.0
TRUST_PROXY=false
RETENTION_DAYS=365
STALE_GPS_MINUTES=10
IDLE_REASON_MINUTES=60
ENV
echo " [OK] الإعداد جاهز"

echo
echo " =============================================="
echo
echo "   على اللاب:     http://$MYIP:3000"
echo "   على التليفون:  http://$MYIP:3000/app/"
echo
echo "   مدير:    admin@test.local / AdminPassword1234"
echo "   مهندس:   اعمله من اللوحة ← المهندسين ← أضف"
echo
echo " =============================================="
echo
echo "  سيب الشاشة دي مفتوحة. للإيقاف: Ctrl+C"
echo

exec node server/dist/index.js
