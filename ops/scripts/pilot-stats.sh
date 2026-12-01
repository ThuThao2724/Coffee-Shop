#!/usr/bin/env bash
# Thong ke dot chay thu voi nguoi dung that: chi tinh don THAT (bo qua don mo phong demo_ va seedo_).
#
#   bash ops/scripts/pilot-stats.sh 2026-12-05 2026-12-07     # tu ngay .. den ngay (gio Viet Nam, tinh ca 2 ngay)
#   bash ops/scripts/pilot-stats.sh 2026-12-05                # chi mot ngay
#
# Chi in so luong, khong in ten, email hay so dien thoai cua khach.
# Can docker compose dang chay; PG_CONTAINER mac dinh la coffe-shop-postgres-1.
set -euo pipefail
export MSYS_NO_PATHCONV=1
PG_CONTAINER="${PG_CONTAINER:-coffe-shop-postgres-1}"

FROM="${1:?Cach dung: bash ops/scripts/pilot-stats.sh TU_NGAY [DEN_NGAY]   (YYYY-MM-DD)}"
TO="${2:-$FROM}"
for d in "$FROM" "$TO"; do
  [[ "$d" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "Ngay khong hop le: $d (dung YYYY-MM-DD)" >&2; exit 1; }
done

money() { # 1234567 -> 1.234.567
  local n="${1%.*}" out=""
  while (( ${#n} > 3 )); do out=".${n: -3}$out"; n="${n:0:${#n}-3}"; done
  echo "$n$out"
}

psql_db() { # db sql  -> rows separated by |
  docker exec -i "$PG_CONTAINER" sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -At -F "|" "$@"' psql -d "$1" -c "$2"
}

LOCAL='(("createdAt" AT TIME ZONE '"'UTC'"') AT TIME ZONE '"'Asia/Ho_Chi_Minh'"')'
REAL="id NOT LIKE 'demo\\_%' AND id NOT LIKE 'seedo\\_%' AND DATE($LOCAL) BETWEEN DATE '$FROM' AND DATE '$TO'"

echo "=============================================================="
echo " THONG KE CHAY THU THUC TE  ($FROM -> $TO, gio Viet Nam)"
echo " Chi tinh don that, khong tinh don mo phong (demo_)"
echo "=============================================================="

IFS='|' read -r total done cancelled other revenue tables members guests days < <(psql_db orderdb "
  SELECT count(*),
         count(*) FILTER (WHERE status::text = 'COMPLETED'),
         count(*) FILTER (WHERE status::text = 'CANCELLED'),
         count(*) FILTER (WHERE status::text NOT IN ('COMPLETED', 'CANCELLED')),
         COALESCE(sum(\"totalAmount\") FILTER (WHERE status::text = 'COMPLETED'), 0),
         count(DISTINCT \"tableId\"),
         count(DISTINCT \"customerId\"),
         count(*) FILTER (WHERE \"customerId\" IS NULL),
         count(DISTINCT DATE($LOCAL))
  FROM orders WHERE $REAL")

if [[ "$total" == "0" ]]; then
  echo "Chua co don that nao trong khoang ngay nay."
  exit 0
fi

printf '%-34s %s\n' "Tong so don:" "$total"
printf '%-34s %s\n' "  - Hoan thanh:" "$done"
printf '%-34s %s\n' "  - Da huy:" "$cancelled"
printf '%-34s %s\n' "  - Dang xu ly / chua thanh toan:" "$other"
printf '%-34s %s d\n' "Doanh thu (don hoan thanh):" "$(money "$revenue")"
printf '%-34s %s\n' "So ngay co don:" "$days"
printf '%-34s %s\n' "So ban khac nhau da goi mon:" "$tables"
printf '%-34s %s\n' "Khach co tai khoan (khac nhau):" "$members"
printf '%-34s %s\n' "Don cua khach vang lai:" "$guests"

echo
echo "--- Theo ngay ------------------------------------------------"
printf '%-12s %8s %8s %14s\n' "Ngay" "So don" "Hoan tat" "Doanh thu (d)"
psql_db orderdb "
  SELECT to_char(DATE($LOCAL), 'DD/MM/YYYY'), count(*),
         count(*) FILTER (WHERE status::text = 'COMPLETED'),
         COALESCE(sum(\"totalAmount\") FILTER (WHERE status::text = 'COMPLETED'), 0)
  FROM orders WHERE $REAL GROUP BY DATE($LOCAL) ORDER BY DATE($LOCAL)" |
  while IFS='|' read -r d n c r; do printf '%-12s %8s %8s %14s\n' "$d" "$n" "$c" "$(money "$r")"; done

echo
echo "--- Theo chi nhanh -------------------------------------------"
declare -A BRANCH
while IFS='|' read -r id name; do BRANCH[$id]="$name"; done < <(psql_db userdb "SELECT id, name FROM branches")
psql_db orderdb "
  SELECT \"branchId\", count(*), COALESCE(sum(\"totalAmount\") FILTER (WHERE status::text = 'COMPLETED'), 0)
  FROM orders WHERE $REAL GROUP BY 1 ORDER BY 2 DESC" |
  while IFS='|' read -r b n r; do
    name="(khong gan chi nhanh)"
    [[ -n "$b" ]] && name="${BRANCH[$b]:-$b}"
    printf '%-30s %6s don %14s d\n' "$name" "$n" "$(money "$r")"
  done

echo
echo "--- 5 mon goi nhieu nhat -------------------------------------"
psql_db orderdb "
  SELECT m.name, sum(i.quantity)
  FROM order_items i JOIN menu_items m ON m.id = i.\"menuItemId\"
  WHERE i.\"orderId\" IN (SELECT id FROM orders WHERE $REAL AND status::text = 'COMPLETED')
  GROUP BY m.name ORDER BY 2 DESC LIMIT 5" |
  while IFS='|' read -r name q; do printf '%-30s %6s ly/phan\n' "$name" "$q"; done

echo
echo "--- Thanh toan -----------------------------------------------"
ids="$(psql_db orderdb "SELECT string_agg(id, ',') FROM orders WHERE $REAL")"
psql_db paymentdb "
  SELECT provider::text, count(*), COALESCE(sum(amount), 0)
  FROM payments
  WHERE status::text = 'PAID' AND \"orderId\" = ANY(string_to_array('$ids', ','))
  GROUP BY 1 ORDER BY 2 DESC" |
  while IFS='|' read -r p n a; do printf '%-30s %6s lan %14s d\n' "$p" "$n" "$(money "$a")"; done
echo "=============================================================="
