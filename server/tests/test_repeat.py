from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from app import repeat

IST = ZoneInfo("Asia/Kolkata")
UTC = timezone.utc


def at(y, m, d, h=9, mi=0, tz=IST):
    return datetime(y, m, d, h, mi, tzinfo=tz)


def test_weekly_from_schedule_moves_to_next_monday():
    due = at(2026, 12, 14)                      # a Monday
    n = repeat.next_dates("FREQ=WEEKLY;BYDAY=MO", None, due, "schedule", 0, now=at(2026, 12, 16))
    assert n.due_at == at(2026, 12, 21) and n.remind_at is None


def test_reminder_keeps_its_gap_to_the_due_date():
    due, remind = at(2026, 12, 14, 17), at(2026, 12, 12, 9)
    n = repeat.next_dates("FREQ=WEEKLY", remind, due, None, 0)
    assert (n.due_at - n.remind_at) == (due - remind)
    assert n.due_at == at(2026, 12, 21, 17)


def test_from_completion_counts_from_now_at_the_same_time():
    due = at(2026, 12, 1, 18)
    n = repeat.next_dates("FREQ=DAILY;INTERVAL=3", None, due, "completion", 0, now=at(2026, 12, 18, 10))
    assert n.due_at == at(2026, 12, 21, 18)


def test_weekday_counts_in_the_users_time_zone():
    # Monday 3 AM in India is Sunday in UTC; "every Monday" must stay Monday local.
    due = at(2026, 12, 14, 3).astimezone(UTC)
    n = repeat.next_dates("FREQ=WEEKLY;BYDAY=MO", None, due, "schedule", 0, tz="Asia/Kolkata")
    assert n.due_at.astimezone(IST) == at(2026, 12, 21, 3)


def test_count_runs_out():
    due = at(2026, 12, 14)
    assert repeat.next_dates("FREQ=DAILY;COUNT=3", None, due, None, 1) is not None
    assert repeat.next_dates("FREQ=DAILY;COUNT=3", None, due, None, 2) is None


def test_until_runs_out():
    due = at(2026, 12, 14)
    assert repeat.next_dates("FREQ=DAILY;UNTIL=20261214T235959Z", None, due, None, 0) is None


def test_no_dates_means_no_repeat():
    assert repeat.next_dates("FREQ=DAILY", None, None, None, 0) is None


def test_monthly_by_rule():
    due = at(2026, 12, 8)                       # second Tuesday of December
    n = repeat.next_dates("FREQ=MONTHLY;BYDAY=2TU", None, due, None, 0)
    assert n.due_at == at(2027, 1, 12)


@pytest.mark.parametrize("bad", ["", "FREQ=SOMETIMES", "DTSTART:20260101\nRRULE:FREQ=DAILY"])
def test_validate_rejects(bad):
    with pytest.raises(ValueError):
        repeat.validate(bad)


def test_validate_strips_prefix():
    assert repeat.validate("RRULE:FREQ=DAILY") == "FREQ=DAILY"
