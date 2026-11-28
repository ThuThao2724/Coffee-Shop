---
description: Sửa lỗi hệ thống Coffee Shop theo hiện trạng 2026-11-28 (dọn PR đang treo, các mục còn mở S5–S14, hoặc lỗi bạn mô tả), quy trình tái hiện → sửa → kiểm chứng → PR
argument-hint: "[mô tả lỗi | pr | S14 | S12,S13 | dot-2 | dot-3 | ra-soat | tat-ca]"
---

# Sửa lỗi hệ thống — Coffee Shop

Phạm vi lần này: **$ARGUMENTS**

- **Để trống:** làm **Bước 0** (PR đang treo), báo cáo, rồi hỏi tôi làm gì tiếp, kèm gợi ý.
- `pr`: chỉ làm Bước 0.
- **Mô tả lỗi** (vd: "khách quét QR bị trắng trang"): sửa đúng lỗi đó theo *Quy trình cho mỗi lỗi*.
- **Mã việc** (`S14`, `S12,S13`) hoặc `dot-2`, `dot-3`: làm các mục tương ứng bên dưới.
- `ra-soat`: rà toàn hệ thống theo `.claude/commands/ra-soat-he-thong.md`, **chỉ báo cáo, chưa sửa**. Thêm lỗi tìm được vào mục *Danh sách lỗi còn mở* của file này với mã tiếp theo (S15, S16…), rồi hỏi tôi làm mục nào.
- `tat-ca`: Bước 0 → Đợt 2 → Đợt 3. **Dừng báo cáo sau mỗi mục.**
- **Việc trước khi lên VPS** (R2, R3, R4, S8): **không làm**. Chỉ làm khi tôi gọi `/sua-loi-con-lai dot-d`.

## Hiện trạng (đo ngày 2026-11-28)

- `main` ở `980c902` (PR #32: checkstyle, S3). Luôn `git fetch origin main:main` trước khi tách nhánh mới.
- `fix/report-chat-answer`: **đã xong (PR #28)**.
- PR đang mở (kiểm tra 2026-11-28):
  - **#19** (user-service rò rỉ kết nối database làm đăng nhập bị treo): đã cập nhật từ `main` sau #31, merge sạch, lỗi vẫn còn trên `main` (chưa có `spring.jpa.open-in-view=false`). Frontend không còn mở `/hr/events`, nhưng ai có token nhân viên mở khoảng 10 luồng là làm treo đăng nhập.
  - **#26** (dịch chữ tiếng Anh trên trang Hóa đơn, Báo cáo, Cài đặt): merge sạch, gộp với `main` không tăng lỗi `tsc`. Đã cập nhật từ `main` sau #31 (lần đỏ trước là do tải Maven thất bại và lỗ hổng `libzstd1`, không do code).
- Frontend: `tsc --noEmit` trên `main` có **12 lỗi cũ**; sửa xong không được làm tăng.
- 13 container đều `healthy`. Chạy trên máy Windows của tôi bằng `docker compose`, link công khai qua Cloudflare quick tunnel. **Chưa lên VPS.**
- Phiên bản: Node 22 (6 service NestJS 11, frontend React 18 / Vite 7 / react-router 7), Spring Boot 3.5.16 / Java 17 (user-, table-service), FastAPI (ai-service), Prisma 5.22, Postgres 15.

Đo lại trước khi làm. Mục nào đã hết thì ghi "đã hết" và bỏ qua.

## Quy tắc bắt buộc

1. **Tái hiện trước → sửa → kiểm chứng lại**, báo cả kết quả trước và sau. Không tái hiện được thì nói rõ, đừng sửa mò.
2. **Logic có sửa thì phải có test chặn lỗi quay lại.** Thử cố ý làm hỏng logic vừa sửa (trên bản sao) để chắc test báo đỏ, rồi khôi phục.
3. **Không phá dữ liệu thật.**
   - Dữ liệu thử dùng tiền tố `TEST`, xóa sạch sau khi thử.
   - Trước khi động vào database: `pg_dumpall | gzip` vào scratchpad, báo đường dẫn.
   - Phép thử ghi nhiều hoặc khó dọn thì chạy trên bộ hệ thống tách riêng `-p coffe-e2e`.
4. **Không đọc/in giá trị bí mật** (`.env`, khóa, mật khẩu, token). Ghi khóa vào `.env` thì soạn lệnh để **tôi tự chạy**, rồi kiểm chứng bằng mã băm.
5. **Nâng major** (NestJS, Prisma, React, Vite, Spring Boot, Postgres, Jest): nêu lý do, rủi ro, công sức rồi **hỏi**. Minor/patch thì tự làm.
6. **Không commit, không push, không merge khi tôi chưa đồng ý.** Hỏi bằng câu hỏi lựa chọn. Mỗi việc một **nhánh mới tách từ `main` mới nhất**; không commit thẳng lên `main`. Merge PR là việc của tôi.
7. Nạp skill phù hợp **trước khi** sửa: gateway / NestJS → `nestjs-expert`; Prisma → `prisma-expert`; user-, table-service → `java-pro`; ai-service → `fastapi-pro`; frontend → `react-best-practices`; Docker → `docker-expert`; phân quyền, bảo mật → `api-security-best-practices`; SePay, gọi giữa các service → `api-integration-specialist`.
8. Sửa gọn, đúng chỗ, theo phong cách code xung quanh. Gặp lỗi khác ngoài phạm vi thì **ghi vào danh sách**, không sửa lan man. Riêng lỗi bảo mật nghiêm trọng thì báo ngay.
9. Chữ hiển thị cho người dùng (giao diện, câu trả lời chatbot, thông báo lỗi) viết **tiếng Việt có dấu**.

## Quy trình cho mỗi lỗi

Làm đúng theo `.claude/commands/sua-loi-du-an.md`, mục *Quy trình cho mỗi lỗi* (tái hiện → nguyên nhân gốc → sửa + test → test trong container → build lại riêng service đó → Trivy 0 lỗi → chạy lại luồng chính → hỏi commit/push → mở sẵn trang tạo PR với mô tả tiếng Việt). Đọc luôn mục *Lưu ý môi trường* ở file đó trước khi build (ổ C gần đầy, RAM thấp, lockfile npm 10.9, file `.sh` phải LF, bẫy trong gateway…).

### Lưu ý mới sau PR #16 → #27 (chưa có trong `sua-loi-du-an.md`)

- **Build Java:** `build.gradle` của user-, table-service đã đặt mirror Maven Central của Google (`maven-central.storage-download.googleapis.com`) lên đầu. Vẫn lỗi TLS thì thử lại; đừng gỡ mirror.
- **Menu khách bắt buộc quét QR bàn:** `MENU_QR_ALLOW_BRANCH_ONLY_TEST=false`. Muốn thử menu khách thì dùng `tableId` (UUID) của một bàn thật thuộc đúng chi nhánh. `/api/tables/1` **không còn** tìm bàn theo số; QR bàn chi nhánh A không mở được menu chi nhánh B.
- **Bàn:** số bàn chỉ duy nhất **trong một chi nhánh** (ràng buộc `(branch_id, number)`); tạo hoặc sửa bàn bắt buộc có chi nhánh. Trùng số trong cùng chi nhánh trả `409`.
- **ai-service:**
  - `createdAt` lưu theo UTC không kèm múi giờ. Truy vấn theo giờ, ngày, thứ trong tuần phải đổi sang `Asia/Ho_Chi_Minh` trước (xem `tests/test_shop_timezone.py`).
  - Gemini có lúc chậm 15–22 giây. Gemini lỗi hay hết giờ **không** được coi là truy vấn lỗi: trả lời từ dữ liệu đã có. Câu hỏi quen thuộc (bán chạy, bán chậm…) trả lời bằng luật, không cần Gemini (xem `tests/test_report_chat_answer.py`).
- **Dữ liệu demo:** `ops/scripts/demo-orders` sinh khoảng 6 tháng đơn với mã có tiền tố `demo_`; gỡ bằng `bash run.sh remove`. Khi so doanh thu hay đếm đơn để kiểm chứng, **tách riêng** đơn `demo_` khỏi đơn thật.
- **Giao diện:** frontend đã đổi sang theme espresso & bronze (PR #22). Nút, màu, khung trang mới phải dùng lại class và biến có sẵn, không thêm màu riêng.
- **Image Scan đỏ trên PR không đụng tới service đó:** thường là image nền vừa có lỗ hổng mới. Build lại `docker build --pull`, quét bằng Trivy 0.70.0 cùng tham số CI để biết gói nào. Gói hệ điều hành có bản vá Debian thì thêm vào dòng `--only-upgrade` của Dockerfile (như `zlib1g`, `libzstd1` ở PR #31); sửa trong **PR riêng**, merge trước, rồi cập nhật các PR khác từ `main`.
- **`python` trên máy là trình khởi chạy Python mới:** `python - <file>` với file có dòng `#!/usr/bin/env bash` đã **chạy luôn file đó** thay vì đọc script từ stdin. Sửa file bằng công cụ sửa file; script chạy trên bản sao phải **chỉ chép kết quả về khi mọi bước qua** (đã có lần chép đè `package.json` rỗng).
- **`git` trong Git Bash với `MSYS_NO_PATHCONV=1`** không hiểu đường dẫn `/c/...`: truyền `$(cygpath -w ...)` cho `git -C`.

---

## Bước 0 — Dọn PR và nhánh đang treo

Làm theo thứ tự, mỗi mục báo kết quả rồi hỏi tôi:

1. **PR #19** (rò rỉ kết nối user-service → đăng nhập treo): ưu tiên cao nhất.
   - Xem trạng thái CI và còn merge sạch vào `main` không (PR mở từ trước #20 → #27). Xung đột thì rebase lên `main` mới trên nhánh của PR, chạy lại test, hỏi trước khi force-push.
   - Kiểm chứng: đăng nhập nhiều lần liên tiếp (tài khoản thử hoặc email không tồn tại, nhớ giới hạn 5 lần sai / 15 phút) mà số kết nối của `userdb` trong `pg_stat_activity` không tăng mãi.
2. **PR #26** (dịch chữ tiếng Anh): kiểm tra CI, xung đột với theme mới (#22); xem nhanh các trang Hóa đơn, Báo cáo, Cài đặt không còn chữ tiếng Anh.
3. ~~Nhánh `fix/report-chat-answer`~~: **đã xong (PR #28)**.
4. Sau khi tôi merge: `git checkout main && git pull`, build lại service liên quan từ `main`, xác nhận CI trên `main` xanh. Xóa nhánh local đã merge (liệt kê, hỏi trước).

---

## Danh sách lỗi còn mở

Bằng chứng gốc của từng mục nằm ở `.claude/commands/sua-loi-con-lai.md`. Dưới đây là kết quả đo lại ngày 2026-11-28.

### Đợt 1 — Đã xong (2026-11-28)

- **S3. Checkstyle:** **đã xong (PR #32).** 55 vi phạm → 0 (49 `if` thêm `{}`, 6 import thừa); bytecode 149 class giống hệt trước/sau; CI có bước *Checkstyle* (`checkstyleMain checkstyleTest`).
- **S7. Gói dev ngừng hỗ trợ:** **đã xong phần `supertest`** (nhánh `chore/dev-deps-supertest`, chờ merge). `supertest` không được import ở đâu nên đã **gỡ** `supertest` và `@types/supertest` khỏi 6 service thay vì nâng. `rimraf@3` còn lại vì đi theo `eslint` 8 → chuyển sang **S12**.
- **S10. Bàn 99 không có chi nhánh:** **đã xong** (xóa trực tiếp trong `tabledb`, sao lưu `pg_dumpall` trước). Đơn `COMPLETED` không đổi (16.261 đơn); 5 đơn đã hủy của bàn 99 vẫn giữ.

### Đợt 3 — Phát hiện khi làm S7 (S12, S13, S14)

#### S12. Bộ công cụ dev cũ: `eslint` 8, `typescript-eslint` 6, `@nestjs/cli` 10
- **Đo 2026-11-28:** cả 6 service NestJS. `npm audit` báo **10 HIGH, 5 moderate, 3 low, tất cả ở gói dev** (`@nestjs/cli`, `@typescript-eslint/*`, `glob`, `minimatch`, `picomatch`, `tmp`); `npm audit --omit=dev` = 0. `eslint` 8 đã hết hỗ trợ và kéo `rimraf@3` (`file-entry-cache` → `flat-cache`). `@nestjs/cli` 10 đang đi cùng NestJS 11. Image không chứa gói dev; bước `npm audit` trong DevSecOps dùng `|| true` nên không chặn.
- **Việc:** **nâng major, hỏi trước.** Đề xuất: `@nestjs/cli` 11, `typescript-eslint` 8, `eslint` 9 (chuyển `.eslintrc` sang `eslint.config.mjs`). Làm thử **1 service** (api-gateway), báo diff lint, rồi mới làm 5 service còn lại. Không đổi luật lint nếu không cần.
- **Kiểm chứng:** `npm audit` (cả dev) 0 HIGH/CRITICAL; `npm ci` hết cảnh báo `rimraf@3`, `eslint@8`; lint không sinh thay đổi code ngoài định dạng; build, test qua.

#### S13. report-service: `exceljs` kéo gói ngừng hỗ trợ vào image
- **Đo 2026-11-28:** `exceljs@4.4.0` → `unzipper@0.10.14` → `fstream@1.0.12` → `rimraf@2.7.1`; cả ba gói cuối đã ngừng hỗ trợ và nằm trong **phụ thuộc chạy thật**. Trivy hiện 0 lỗi.
- **Việc:** xem `exceljs` có bản mới bỏ `unzipper` cũ không, hoặc dùng `overrides` nâng `unzipper` (kiểm tra API `exceljs` dùng có đổi không). Nếu không có cách an toàn: ghi "theo dõi", để Trivy báo khi có lỗ hổng.
- **Kiểm chứng:** xuất báo cáo Excel từ trang Báo cáo vẫn mở được file; test report-service qua; Trivy 0.

#### S14. payment-service khai báo gói npm `crypto` thừa
- **Đo 2026-11-28:** `"crypto": "^1.0.1"` trong `dependencies` (gói giữ chỗ, đã ngừng hỗ trợ). Code `import { createHmac, timingSafeEqual } from 'crypto'` luôn dùng module có sẵn của Node.
- **Việc:** gỡ khỏi `dependencies`, tạo lại lockfile bằng npm 10.9.
- **Kiểm chứng:** lint, build, test qua; build lại image, `healthy`, Trivy 0; webhook SePay không key → `400`, có key đúng với nội dung không khớp → `200` `payment-not-found`.

### Đợt 2 — Cần tôi quyết định (S9, S5, S6)

#### S9. Bộ đếm đăng nhập sai nằm trong bộ nhớ
- **Đo 2026-11-28:** `apps/backend/api-gateway/src/proxy/login-rate-limiter.ts` vẫn dùng `Map` trong bộ nhớ, trong khi `ops/k8s/hpa-api-gateway.yaml` tự tăng số bản gateway.
- **Việc:** hỏi tôi có deploy bằng k8s không. Không: ghi chú trong `ops/k8s/README.md`. Có: chuyển bộ đếm sang Redis.
- **Kiểm chứng (nếu chuyển):** 8 lần sai bằng email không tồn tại → từ lần 6 trả `429`; khởi động lại gateway bộ đếm vẫn giữ; 2 bản gateway dùng chung bộ đếm.

#### S5. Spring Boot 4: **hạn 2027-03-01, còn khoảng 3 tháng**
- `.trivyignore` chấp nhận CVE-2026-47884 và CVE-2026-47890 tới 2027-03-01; sau ngày đó bước quét image trong CI sẽ đỏ.
- **Việc:** **không tự nâng.** Liệt kê thay đổi của Spring Boot 4 với 2 service (Jakarta EE 11, Jackson 3, Spring Security 7, API bị bỏ đang dùng), ước lượng công sức, rồi hỏi: nâng, hay gia hạn `.trivyignore` kèm lý do.

#### S6. `postgres:15-alpine` còn lỗi Go stdlib trong `gosu`
- **Việc:** `docker pull postgres:15-alpine`, quét lại bằng Trivy. Còn lỗi thì ghi "chưa có bản vá". Không nâng major Postgres khi chưa hỏi.

---

## Báo cáo sau mỗi mục

| Mã | Việc | Trạng thái (đã xong / đã hết từ trước / bỏ qua / cần quyết định / tôi phải tự làm) | File đã sửa | Kiểm chứng trước → sau |
|---|---|---|---|---|

Sau bảng, ghi ngắn gọn bằng tiếng Việt:
- Service đã build lại và trạng thái của chúng.
- Kết quả test, quét Trivy, luồng chính đã chạy lại.
- Lệnh tôi cần tự chạy (nếu có).
- **Câu hỏi cho bước tiếp theo.**

Cuối cùng cập nhật file này: ghi "đã xong (PR #…)" cho mục đã merge, sửa mục *Hiện trạng*, thêm lỗi mới với mã tiếp theo. Đồng bộ trạng thái sang `.claude/commands/sua-loi-con-lai.md`.
