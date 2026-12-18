"""Repeating reminders and to-dos (RFC 5545 RRULE).

Marking a repeating item done moves its dates to the next occurrence instead of finishing it.
`repeat_from` says where the next date counts from:
- "schedule" (default): the next occurrence after the current date, e.g. every Monday.
- "completion": counted from now, at the same time of day, e.g. 3 days after you finish it.

The reminder and the due date move together, keeping the gap between them.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from zoneinfo import ZoneInfo

from dateutil.rrule import rrulestr


@dataclass
class Next:
    remind_at: datetime | None
    due_at: datetime | None


def validate(rule: str) -> str:
    """Return the rule without an "RRULE:" prefix, or raise ValueError if it doesn't parse."""
    rule = rule.strip()
    if rule.upper().startswith("RRULE:"):
        rule = rule[6:]
    if not rule or "\n" in rule or "DTSTART" in rule.upper():
        raise ValueError("give one RRULE line, without DTSTART")
    rrulestr(rule, dtstart=datetime(2026, 1, 1, tzinfo=timezone.utc))  # raises ValueError when invalid
    return rule


def next_dates(rule: str, remind_at: datetime | None, due_at: datetime | None, repeat_from: str | None,
               done_count: int, now: datetime | None = None, tz: str | None = None) -> Next | None:
    """The item's dates after this completion, or None when the repeat has run out (UNTIL passed
    or COUNT reached: `done_count` is how many times it was done before, this one excluded).

    `tz` is the user's time zone: weekdays and times of day are counted there, so "every Monday
    at 9" stays Monday 9 AM local even where that is Sunday in UTC."""
    if tz:
        zone = ZoneInfo(tz)
        remind_at = remind_at.astimezone(zone) if remind_at else None
        due_at = due_at.astimezone(zone) if due_at else None
    anchor = due_at or remind_at
    if anchor is None:
        return None
    now = now or datetime.now(timezone.utc)
    rule = validate(rule)
    count = _count(rule)
    if count is not None and done_count + 1 >= count:
        return None
    if count is not None:   # the count is tracked by completions, so let the rule itself run on
        rule = ";".join(p for p in rule.split(";") if not p.upper().startswith("COUNT="))

    if repeat_from == "completion":
        base = now.astimezone(anchor.tzinfo).replace(hour=anchor.hour, minute=anchor.minute,
                                                     second=anchor.second, microsecond=0)
    else:
        base = anchor
    occurrences = rrulestr(rule, dtstart=base)
    nxt = occurrences.after(base, inc=False)
    if nxt is None:
        return None
    shift: timedelta = nxt - anchor
    return Next(remind_at=remind_at + shift if remind_at else None, due_at=due_at + shift if due_at else None)


def _count(rule: str) -> int | None:
    for part in rule.split(";"):
        key, _, value = part.partition("=")
        if key.upper() == "COUNT":
            return int(value)
    return None
