# Phương pháp sinh dữ liệu đơn hàng mô phỏng

Tài liệu này mô tả cách tạo dữ liệu bán hàng dùng cho các chức năng báo cáo và AI của hệ thống. Mục đích là để người đọc biết **dữ liệu nào có nguồn kiểm chứng** và **dữ liệu nào là giả định của mô hình**.

## 1. Vì sao dùng dữ liệu mô phỏng

Hệ thống chưa vận hành tại một quán thật, nên chưa có lịch sử bán hàng. Các chức năng dự báo doanh thu (Prophet), phân tích theo giờ, món bán chạy theo khung giờ, ảnh hưởng thời tiết và dự báo nguyên liệu đều cần vài tháng dữ liệu để chạy. Vì vậy dữ liệu được sinh bằng chương trình theo các quy tắc nêu dưới đây.

Dữ liệu mô phỏng được **tách biệt hoàn toàn** khỏi dữ liệu thật:

- Mọi bản ghi mô phỏng có mã bắt đầu bằng `demo_`.
- Không bản ghi mô phỏng nào gắn với tài khoản khách hàng.
- Xóa toàn bộ bằng `bash run.sh remove`. Đơn hàng thật không bị ảnh hưởng.

Khi triển khai thật, các chức năng báo cáo và AI chạy trên dữ liệu thật mà không cần sửa mã nguồn.

## 2. Dữ liệu có nguồn kiểm chứng

| Thành phần | Nguồn | Cách dùng |
|---|---|---|
| **Lượng mưa từng ngày** | Open-Meteo Historical Weather API, dữ liệu tái phân tích ERA5 của ECMWF / Copernicus (giấy phép CC BY 4.0) | Tải bằng `fetch_weather.py` vào `weather/rain_daily.csv`. Mỗi chi nhánh dùng lượng mưa thật của thành phố nơi đặt chi nhánh: TP.HCM (Quận 1) và Đà Nẵng (Hải Châu). |
| **Ngày lễ** | Lịch nghỉ lễ chính thức và các ngày kỷ niệm của Việt Nam | 2/9 Quốc khánh, Trung thu, 20/10, 1/6, 8/3, 14/2 có lượng khách tăng. |
| **Thực đơn, giá bán, bàn, chi nhánh** | Dữ liệu cấu hình thật của hệ thống | Đọc từ database bằng `run.sh export`. Phụ thu size giống hệt cách order-service tính. |
| **Mặt bằng giá** (để đối chiếu) | Báo cáo thị trường Kinh doanh Ẩm thực tại Việt Nam năm 2024 của iPOS.vn và Nestlé Professional | Báo cáo ghi nhận đồ uống giá 21.000–35.000 đồng có tần suất tiêu dùng lớn nhất. Trong dữ liệu sinh ra, 50% số ly bán có giá gốc trong khoảng này. |

Cùng một nguồn thời tiết được dùng cho **chức năng AI phân tích ảnh hưởng thời tiết** (`/api/ai/forecast/weather`), với cùng tọa độ và cùng ngưỡng ngày mưa. Vì vậy kết quả AI có thể đối chiếu trực tiếp với dữ liệu đầu vào.

## 3. Giả định của mô hình

Các tham số sau **không lấy từ nguồn thống kê** mà là giả định hợp lý cho một quán cà phê đô thị. Tất cả được khai báo tập trung ở đầu `generate.py`, nên có thể hiệu chỉnh khi có dữ liệu POS thật.

| Tham số | Giá trị giả định | Ghi chú |
|---|---|---|
| Lượng khách cơ bản / ngày | Trung Tâm 58, Riverside 36 | Trước khi nhân các hệ số bên dưới. |
| Phân bố theo giờ | Trung Tâm (khu văn phòng) đông 7–9h; Riverside (sân thượng ven sông) đông 15–21h | Trọng số theo từng giờ, 7h–21h. |
| Hệ số theo thứ | Thứ 2: 0,88 … Thứ 7: 1,28, Chủ nhật: 1,22 | Cuối tuần đông hơn. |
| Xu hướng tăng trưởng | Tăng tuyến tính từ 0,86 lên 1,14 trong kỳ | Mô phỏng quán mới mở, lượng khách tăng dần. |
| Ngày mưa | Từ 5 mm/ngày là mưa vừa, từ 20 mm/ngày là mưa to | ERA5 là trung bình trên ô lưới khoảng 25 km, nên ghi nhận mưa phùn nhẹ vào hầu hết các ngày mùa mưa. Ngưỡng 5 mm loại các ngày này. |
| Ảnh hưởng của mưa | Khách giảm 10% (Trung Tâm) hoặc 16% (Riverside, khu ngồi ngoài trời). Mưa to giảm thêm 10%. Buổi chiều giảm 30%. Đồ nóng bán nhiều hơn 25% | |
| Cơ cấu món theo khung giờ | Sáng: cà phê, bánh; trưa và chiều: trà, sinh tố, matcha | Trọng số theo từng buổi. |
| Size / đá / đường | S 58%, M 32%, L 10%; ít đá 30%; ít đường 38% | |
| Số món mỗi đơn | 1 món: 52%, 2: 31%, 3: 13%, 4: 4% | |
| Tỷ lệ hủy đơn | 2% | |
| Thanh toán SePay | Tăng từ 30% lên 50% trong kỳ, còn lại là tiền mặt | |

## 4. Tính lặp lại

- Hạt giống ngẫu nhiên cố định (`20261118`), nên cùng dữ liệu đầu vào luôn cho ra đúng một bộ dữ liệu.
- File thời tiết `weather/rain_daily.csv` được lưu trong repo, nên kết quả không phụ thuộc vào lần tải lại.

## 5. Kết quả của bộ dữ liệu hiện tại

Chạy ngày 01/12/2026 với `--end 2026-11-30`:

| | Trung Tâm (TP.HCM) | Riverside (Đà Nẵng) |
|---|---|---|
| Khoảng thời gian | 03/06–30/11/2026 (181 ngày) | 03/06–30/11/2026 (181 ngày) |
| Đơn hoàn thành | 10.171 (56,2 đơn/ngày) | 6.199 (34,2 đơn/ngày) |
| Doanh thu | 822.190.000 đ | 513.963.000 đ |
| Ngày mưa vừa / mưa to (dữ liệu thật) | 74 / 13 | 44 / 23 |

Giá trị trung bình mỗi hóa đơn là 81.622 đ. Đà Nẵng mưa nhiều vào tháng 9–11, còn TP.HCM mưa nhiều vào tháng 6–10, khớp với đặc điểm khí hậu hai miền.

Chức năng AI phân tích thời tiết, chạy trên bộ dữ liệu này, cho kết quả: doanh thu ngày mưa ở mức khoảng 0,92 lần (TP.HCM) và 0,90 lần (Đà Nẵng) so với trung bình cùng thứ trong tuần, còn ngày khô ở mức khoảng 1,08 và 1,06 lần.

## 6. Chạy thử với người dùng thật

Dữ liệu mô phỏng chỉ dùng cho báo cáo và AI. Để kiểm chứng hệ thống hoạt động với người dùng thật, tổ chức một đợt chạy thử: người tham gia quét QR tại bàn, gọi món, nhân viên pha chế và thanh toán trên hệ thống. Các đơn này là đơn thật, không có mã `demo_`.

In số liệu của đợt chạy thử (chỉ tính đơn thật, không in thông tin cá nhân của khách):

```bash
bash ops/scripts/pilot-stats.sh 2026-12-05 2026-12-07   # từ ngày .. đến ngày, giờ Việt Nam
```

Kết quả gồm: số đơn (hoàn thành, hủy, đang xử lý), doanh thu, số bàn, số khách có tài khoản, số liệu theo ngày và theo chi nhánh, 5 món gọi nhiều nhất, và cơ cấu phương thức thanh toán.

## 7. Tài liệu tham khảo

1. Open-Meteo. *Historical Weather API*. https://open-meteo.com/en/docs/historical-weather-api
2. Hersbach, H. et al. (2020). The ERA5 global reanalysis. *Quarterly Journal of the Royal Meteorological Society*, 146(730), 1999–2049. https://doi.org/10.1002/qj.3803
3. iPOS.vn & Nestlé Professional (2025). *Báo cáo thị trường Kinh doanh Ẩm thực tại Việt Nam năm 2024*. https://www.brandsvietnam.com/congdong/topic/346424-ipos-vn-va-nestle-professional-cong-bo-bao-cao-thi-truong-kinh-doanh-am-thuc-tai-viet-nam-nam-2024
