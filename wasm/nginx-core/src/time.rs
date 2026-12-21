//! Log-local time as small integers. A date key counts days in a calendar of 31-day months
//! and a slot key counts five-minute slots in it, so both order by time without any date
//! arithmetic while lines are parsed.

pub(crate) const SLOT_MINUTES: u32 = 5;
pub(crate) const SLOTS_PER_HOUR: u32 = 60 / SLOT_MINUTES;
pub(crate) const SLOTS_PER_DAY: u32 = 24 * SLOTS_PER_HOUR;

pub(crate) fn date_key(year: u32, month: u32, day: u32) -> u32 {
    (year * 12 + month - 1) * 31 + day - 1
}

fn civil(date: u32) -> (u32, u32, u32) {
    (date / 372, date / 31 % 12 + 1, date % 31 + 1)
}

pub(crate) fn date_label(date: u32) -> String {
    let (year, month, day) = civil(date);
    format!("{year:04}-{month:02}-{day:02}")
}

/// The inverse of `date_label`.
pub(crate) fn parse_date(label: &str) -> Option<u32> {
    let mut parts = label.splitn(3, '-').map(|part| part.parse::<u32>().ok());
    let (year, month, day) = (parts.next()??, parts.next()??, parts.next()??);
    ((1..=9999).contains(&year) && (1..=12).contains(&month) && (1..=31).contains(&day))
        .then(|| date_key(year, month, day))
}

/// Epoch milliseconds of a slot's start, reading the log-local time as UTC.
pub(crate) fn slot_ms(slot: u32) -> i64 {
    let (year, month, day) = civil(slot / SLOTS_PER_DAY);
    // Days from the civil calendar (Howard Hinnant), with years starting in March.
    let year = i64::from(year) - i64::from(month <= 2);
    let month = i64::from(month + 9) % 12;
    let day_of_year = (153 * month + 2) / 5 + i64::from(day) - 1;
    let days = year * 365 + year / 4 - year / 100 + year / 400 + day_of_year - 719_468;
    (days * 1440 + i64::from(slot % SLOTS_PER_DAY * SLOT_MINUTES)) * 60_000
}
