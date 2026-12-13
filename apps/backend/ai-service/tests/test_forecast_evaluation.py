import random
from datetime import date, timedelta

import app.main as main


def days_from(start: date, count: int) -> list[date]:
    return [start + timedelta(days=i) for i in range(count)]


def test_latest_run_skips_isolated_days_after_a_gap():
    # The demo history ends on 30/11, then three pilot days arrive on 02/12, 05/12 and 10/12.
    history = days_from(date(2026, 6, 3), 181)
    days = history + [date(2026, 12, 2), date(2026, 12, 5), date(2026, 12, 10)]
    assert main.latest_contiguous_run(days, 14) == (0, 181)


def test_latest_run_is_the_most_recent_long_enough_one():
    older = days_from(date(2026, 1, 1), 40)
    newer = days_from(date(2026, 3, 1), 20)
    assert main.latest_contiguous_run(older + newer, 14) == (40, 60)
    assert main.latest_contiguous_run(older + newer[:5], 14) == (0, 40)


def test_no_run_when_the_shop_closes_every_week():
    days = [d for d in days_from(date(2026, 1, 5), 120) if d.weekday() != 0]
    assert main.latest_contiguous_run(days, 14) is None
    assert main.latest_contiguous_run([], 14) is None


def fake_history(days: list[date], tail: list[date]) -> list[dict]:
    rng = random.Random(20261213)
    weekday_factor = [0.88, 0.92, 0.95, 0.97, 1.05, 1.28, 1.22]
    rows = [
        {"date": d.isoformat(), "revenue": 5_000_000 * weekday_factor[d.weekday()] * rng.uniform(0.95, 1.05)}
        for d in days
    ]
    # A couple of real pilot orders: tiny revenue, far below the simulated days.
    rows += [{"date": d.isoformat(), "revenue": 50_000.0} for d in tail]
    return rows


def test_mape_ignores_a_sparse_tail_but_the_forecast_still_trains_on_it(monkeypatch):
    days = days_from(date(2026, 8, 1), 120)
    tail = [days[-1] + timedelta(days=2), days[-1] + timedelta(days=5), days[-1] + timedelta(days=10)]
    monkeypatch.setattr(main, "historical_daily_revenue", lambda _branch, _days: fake_history(days, tail))

    points, meta = main.build_revenue_forecast_from_history("branch-1", 7)

    assert meta["source"] == "prophet"
    assert meta["historyDays"] == 123
    assert meta["mape"] is not None and meta["mape"] < 15
    assert meta["evaluation"]["window"] == "latest-contiguous-run"
    assert meta["evaluation"]["to"] == days[-1].isoformat()
    assert meta["evaluation"]["days"] == 24
    assert meta["evaluation"]["excludedTrailingDays"] == 3
    assert len(points) == 7


def test_mape_falls_back_to_the_whole_history_without_a_long_run(monkeypatch):
    days = [d for d in days_from(date(2026, 8, 3), 140) if d.weekday() != 0]
    monkeypatch.setattr(main, "historical_daily_revenue", lambda _branch, _days: fake_history(days, []))

    _points, meta = main.build_revenue_forecast_from_history("branch-1", 7)

    assert meta["source"] == "prophet"
    assert meta["evaluation"]["window"] == "all-history"
    assert meta["evaluation"]["to"] == days[-1].isoformat()
    assert meta["evaluation"]["excludedTrailingDays"] == 0
    assert meta["mape"] is not None and meta["mape"] < 15
