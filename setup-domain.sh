#!/bin/bash
echo ""
echo "  △ CrownyOS RNS 도메인 설정"
echo ""

DOMAINS="crowny home.crowny medical.crowny demo.crowny db.crowny rns.crowny studio.crowny health.kps weather.kps emergency.kps"

for d in $DOMAINS; do
  if grep -q "$d" /etc/hosts; then
    echo "  ✅ $d 이미 등록됨"
  else
    echo "127.0.0.1    $d" >> /etc/hosts
    echo "  ➕ $d 추가"
  fi
done

dscacheutil -flushcache 2>/dev/null
killall -HUP mDNSResponder 2>/dev/null
echo ""
echo "  ✅ 완료! 이제 브라우저에서:"
echo "     http://crowny:7300                → Crowny Browser"
echo "     http://medical.crowny:7300        → 의료 HTML 번역"
echo "     http://health.kps:7300            → 공공건강 HTML 번역"
echo ""
