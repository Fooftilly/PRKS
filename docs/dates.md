# Dates of people, files and events

A date in a source is often not a day: "around 1844", "before March 1851",
"5th century BC". PRKS keeps the text and works out which days it can mean.

| Part | Place |
|---|---|
| The reader on the server | `backend/domain/dates/reader.py` |
| The same reader in the browser | `frontend-app/src/domain/dates.ts` |
| Cases that both must read alike | `tests/fixtures/dates.json` |

`created_at`, `updated_at` and each other time that PRKS measures itself is a
`timestamptz`, not a date of this kind.

## What the reader gives

`read(text)` (`readDate` in the browser) gives nothing when it does not
understand the text. PRKS then keeps the text, but cannot sort by it. Such a text
MUST NOT be refused.

| Field | Meaning |
|---|---|
| `edtf` | The value in EDTF, the [Extended Date/Time Format](https://www.loc.gov/standards/datetime/) |
| `calendar` | `gregorian`, or `julian` for a date with "(old style)" |
| `kind` | `date`; `between`: one date in a time; `range`: the whole time |
| `precision` | `day`, `month`, `year`, `decade` or `century`: the widest one in the date |
| `approximate`, `uncertain` | "around", and a question mark |
| `first`, `last` | The first and the last possible day, as a count of days from 1970-01-01. Empty on an open side |
| `words` | A readable form in English. The reader reads it back to the same value |

`iso_day` writes a day as `-0427-03-15`. A count of days sorts and compares
without a special case for years before our era, which the date types of
PostgreSQL, Python and JavaScript do not have in common.

## Forms

| Text | EDTF | First day | Last day |
|---|---|---|---|
| `1844` | `1844` | 1844-01-01 | 1844-12-31 |
| `May 1844`, `1844-05` | `1844-05` | 1844-05-01 | 1844-05-31 |
| `12 May 1844`, `May 12, 1844`, `12/05/1844`, `12051844`, `1844-05-12` | `1844-05-12` | 1844-05-12 | 1844-05-12 |
| `1840s` | `184X` | 1840-01-01 | 1849-12-31 |
| `19th century`, `1800s` | `18XX` | 1800-01-01 | 1899-12-31 |
| `around 1844`, `circa`, `c.`, `ca.`, `about`, `~` | `1844~` | 1839-01-01 | 1849-12-31 |
| `1844?` | `1844?` | 1844-01-01 | 1844-12-31 |
| `c. 1844?` | `1844%` | 1839-01-01 | 1849-12-31 |
| `before March 1851` | `[..1851-02]` | open | 1851-02-28 |
| `after 1851` | `[1852..]` | 1852-01-01 | open |
| `between 1840 and 1850` | `[1840..1850]` | 1840-01-01 | 1850-12-31 |
| `1840–1850`, `1840-50`, `from 1840 to 1850` | `1840/1850` | 1840-01-01 | 1850-12-31 |
| `since 1840`, `1840–` | `1840/..` | 1840-01-01 | open |
| `until 1850` | `../1850` | open | 1850-12-31 |
| `early 19th century` | `[1800..1833]` | 1800-01-01 | 1833-12-31 |
| `mid-19th century` | `[1834..1866]` | 1834-01-01 | 1866-12-31 |
| `late 1844` | `[1844-09..1844-12]` | 1844-09-01 | 1844-12-31 |
| `428 BC`, `428 BCE`, `-428` | `-0427` | -0427-01-01 | -0427-12-31 |
| `5th century BC` | `-04XX` | -0499-01-01 | -0400-12-31 |
| `420s BC` | `[-0428..-0419]` | -0428-01-01 | -0419-12-31 |
| `c. 535 – c. 475 BC` | `-0534~/-0474~` | -0539-01-01 | -0469-12-31 |
| `AD 79`, `79 CE` | `0079` | 0079-01-01 | 0079-12-31 |
| `25 October 1917 (old style)` | `1917-10-25`, `julian` | 1917-11-07 | 1917-11-07 |

The start of a range takes what it does not say from the end: `3–5 May 1844`,
`5th–4th century BC`.

Each EDTF value of this table is also understood as text. No other part of EDTF
is in use: no season, no time of day, no sign on one part of a date, no year of
more than four digits, and no list of dates.

## Rules

- **Around.** It reaches 10 days to each side of a day, 3 months of a month, 5
  years of a year or a decade, and 25 years of a century. "Before", "after",
  "early", "middle" and "late" turn a decade or a century into years, so "after
  around the 19th century" reaches 5 years: `[1900~..]`.
- **A question mark** does not change the days. The source is in doubt, not the
  size of the time.
- **Early, middle and late** are the three thirds.
- **Centuries.** The 19th century is 1800 to 1899, as in EDTF. The 1st century
  starts with the year 1.
- **Years before our era.** ISO 8601 has a year 0, so 428 BC is `-0427`.
  `iso_year` is the only function that does this step. A minus with a year and
  nothing else is the count of people: `-428` is 428 BC and `-1200` is 1200 BC.
  A year of four digits with a 0 in front, or with more behind it, is EDTF.
- **A dash between years.** `2001–05` with a dash is 2001 to 2005. `2001-05` with
  a hyphen is May 2001.
- **Two digits.** `May 44` can be 1944, so it is not understood. `May 44 BC` and
  `44 AD` are.
- **Day before month.** `05/04/1844` is 5 April. `05/13/1844` is not understood.
- **Old style.** The value keeps the written day. The days are those of the
  common calendar. Without the mark PRKS assumes nothing, also before 1582.
- **Limits.** The years are 9999 BC to 9999.
- **Length.** A text of more than 100 characters is not understood.

## Store a date

Store three values: the text, `edtf` and `calendar`. The server reads the text
again and MUST refuse a value that does not fit it. The browser MUST NOT send the
first and the last day: the server works them out with `from_edtf`. Store them as
`integer` when a query sorts or filters by them.

The year and the published date of a file stay text. `of_work` (`dateOfWork`)
gives their date. A citation has its own rules in `csl_format.py`, because CSL
knows fewer forms.

## Sort and filter

- `sort_key` (`compareDates`) sorts by the first possible day, then by the last.
  For an open side the known day counts, so "before 1851" stands at 1850. A date
  that is not understood comes last.
- `certainly_in` is true when the whole date is in the period and has no question
  mark. `possibly_in` is true when the date can touch the period.
