from fastapi.testclient import TestClient

import app.main as main

MANAGER = {'x-actor-role': 'MANAGER', 'x-actor-branch-id': 'branch-a', 'x-actor-user-id': 'm1'}


def test_city_for_address_matches_with_or_without_accents():
    assert main.city_for_address('88 Tran Phu, Hai Chau, Da Nang') == 'Da Nang'
    assert main.city_for_address('88 Trần Phú, Hải Châu, Đà Nẵng') == 'Da Nang'
    assert main.city_for_address('1 Le Loi, Quan 1, TP HCM') == 'TP Ho Chi Minh'
    assert main.city_for_address('12 Hàng Bài, Hoàn Kiếm, Hà Nội') == 'Ha Noi'


def test_city_for_address_defaults_to_ho_chi_minh():
    assert main.city_for_address(None) == 'TP Ho Chi Minh'
    assert main.city_for_address('Duong so 5, Khu cong nghiep') == 'TP Ho Chi Minh'
    # "hcm" only matches as a word, not inside another one.
    assert main.city_for_address('Khu dan cu Phcmx') == 'TP Ho Chi Minh'


def test_weather_uses_the_branch_city_and_5mm_rain_days(monkeypatch):
    captured = {}

    def fake_sql(url, sql, params=None):
        assert url == 'postgresql://example.invalid/userdb'
        assert 'FROM branches' in sql
        return [{'address': '88 Tran Phu, Hai Chau, Da Nang'}]

    def fake_impl(branch_id, lat, lon, rain_mm):
        captured.update(branch=branch_id, lat=lat, lon=lon, rain_mm=rain_mm)
        return {'branchId': branch_id, 'days': [], 'stats': {}}

    monkeypatch.setattr(main, 'USER_DATABASE_URL', 'postgresql://example.invalid/userdb')
    monkeypatch.setattr(main, 'execute_sql_with_url', fake_sql)
    monkeypatch.setattr(main, '_forecast_weather_impl', fake_impl)
    main.WEATHER_CACHE.clear()

    response = TestClient(main.app).get('/api/ai/forecast/weather?branchId=branch-a', headers=MANAGER)

    assert response.status_code == 200
    assert (captured['lat'], captured['lon']) == main.CITY_COORDINATES['Da Nang'][:2]
    assert captured['rain_mm'] == 5.0
    assert response.json()['location']['city'] == 'Da Nang'
