# Life OS data format

This describes everything Life OS stores, precisely enough to write an importer
from another tool without reading the code. The same format is used by

- **Export everything (JSON)** in Settings,
- **Import JSON export** in Settings and the `POST api/import` endpoint,
- `GET api/data`, which is how the app loads its data,
- the demo data generator (`app/demo.js`).

## The export file

One JSON object with twelve keys, one per collection. Each collection is an
object that maps a document id to a document:

```json
{
  "days":       {"2026-03-09": {"date": "2026-03-09", "rating": 4, "recap": "..."}},
  "habits":     {"h_read": {"id": "h_read", "name": "Read 20 minutes", "...": "..."}},
  "habit_log":  {"2026-03-09_h_read": {"date": "2026-03-09", "habitId": "h_read", "done": true}},
  "sports":     {},
  "activities": {},
  "people_log": {},
  "tasks":      {},
  "periods":    {},
  "plan":       {},
  "plan_log":   {},
  "goals":      {"me": {"id": "me", "kind": "me", "title": "Me", "notes": "..."}},
  "settings":   {"main": {"sportTypes": [], "areas": [], "theme": {}}}
}
```

An import may leave collections out, and may contain only some documents. It
**upserts**: a document with an existing id replaces the stored one as a whole
(there is no field-level merge), and nothing is ever deleted by an import.

## The encrypted backup file

"Encrypted backup" in Settings, and the offer that appears when a week is
closed, write the same export, locked with a password. On an install it has
to be the Life OS password of that moment: the server checks it before the
file is made, so a typing mistake cannot lock a backup. The file is a JSON
object:

```json
{
  "lifeos_backup": 1,
  "created": "2026-03-09T18:30:00.000Z",
  "kdf": "PBKDF2-HMAC-SHA256",
  "iterations": 600000,
  "salt": "base64, 16 bytes",
  "cipher": "AES-256-GCM",
  "iv": "base64, 12 bytes",
  "data": "base64: the encrypted export, followed by the 16-byte GCM tag"
}
```

The key is PBKDF2-HMAC-SHA256 over the password (UTF-8) with the given salt
and iteration count, 32 bytes long. The plaintext is the export file above.
Everything happens in the browser; neither the password nor the key is
stored anywhere. A backup keeps opening with the password it was saved
with, also after the Life OS password has changed.

To use one: "Import export or backup" in Settings asks for its password and
then imports it like an export. Without the app:

```sh
node tools/open-backup.mjs life-os-backup-2026-03-09-1830.json export.json
```

## Rules for every document

| Rule | Detail |
|------|--------|
| Collections | Exactly these twelve names. Anything else is refused. |
| Id characters | `^[A-Za-z0-9_\-.~:@+]+$`, at most 200 characters. No spaces, slashes or non-ASCII letters. |
| Id and document agree | The key a document is stored under must equal the id derived from the document (next table). |
| Document | A JSON object. Standard JSON only (no `NaN`, no `Infinity`), UTF-8. |
| Size | At most 256 KiB per document as stored (compact JSON). At most 64 MiB per import request. |
| Unknown fields | Kept as they are. The app ignores fields it does not know. |

How the id is derived:

| Collection | Id |
|------------|----|
| `days` | the `date` field, for example `2026-03-09` |
| `habit_log` | `date` + `_` + `habitId`, for example `2026-03-09_h_read` |
| `settings` | always `main` |
| all others | the `id` field |

Conventions used throughout:

- **date**: a calendar day as `YYYY-MM-DD` in the user's local time. No time
  zone is stored. In the interface "today" lasts until 04:00 the next morning.
- **timestamp**: milliseconds since the Unix epoch, as a number
  (`Date.now()` in JavaScript).
- **text**: free text, may contain line breaks.
- Empty and missing mean the same: leave out what you do not have. Use `null`
  only where the tables below say so.
- Ids only need to be unique within their collection. The app itself generates
  ids like `t_mf3k2a9cq1` (a prefix, the time in base 36, four random
  characters); an importer can use anything that fits the pattern, for example
  `t_notion_1f3a`. Deterministic ids make an import safe to run twice.

## Collections

### `days`: the journal, one document per calendar day

| Field | Type | Meaning |
|-------|------|---------|
| `date` | date | The day. Also the id. Required. |
| `rating` | integer 1 to 5, or `null` | How the day was. |
| `core` | boolean | A "core memory" day, shown in gold. |
| `focus` | string | The focus of the day, one line. |
| `recap` | text | What happened. |
| `highlight` | text | |
| `lowlight` | text | |
| `learnings` | text | Shown as "Drifts and learnings". |
| `memory` | text | Something to remember. |
| `updatedAt` | timestamp | Last change. |

A day without a document is simply an empty day.

### `habits`: habit definitions

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `name` | string | |
| `icon` | string | A symbol name from the list at the end, for example `menu_book`. |
| `color` | string | `#RRGGBB`. |
| `order` | integer | Position in the row of habits, from 0. |
| `archived` | boolean | An archived habit is no longer offered for new days. |
| `archivedAt` | date | When it was archived (only when `archived`). |
| `ranges` | list of `{from, to}` | The periods in which the habit was active: `from` is a date, `to` is a date or `null` for "still running". A day only counts for or against a habit inside one of its ranges. |
| `createdAt` | timestamp | |

A habit that was always active has `"ranges": [{"from": "2020-01-01", "to": null}]`.
An archived one has only closed ranges, for example
`[{"from": "2025-09-01", "to": "2025-11-30"}]`.

### `habit_log`: one document per habit per day, only when done

| Field | Type | Meaning |
|-------|------|---------|
| `date` | date | Required. |
| `habitId` | string | The `id` of a habit. Required. |
| `done` | boolean | Always `true`. |
| `at` | timestamp | When it was ticked. |

A habit that was not done on a day has no document for that day.

### `sports`: sport definitions

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. The app uses `s_` plus the name in lower case with every run of other characters replaced by `-`, for example `s_table-tennis`. |
| `name` | string | Must be unique; activities refer to it. |
| `type` | string | The `name` of an entry in `settings.main.sportTypes`, or `""`. The type gives the colour. |
| `icon` | string | A symbol name, or `""` to let the app choose from the name. |
| `createdAt` | timestamp | |

### `activities`: sport sessions

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `date` | date | The day of the session. |
| `sport` | string | The `name` of a sport. If no such sport exists the app creates one without a type when it next loads. |
| `note` | string | What, and how it went. |
| `createdAt` | timestamp | Also orders several sessions on one day. |

### `people_log`: who you spent time with

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `date` | date | |
| `people` | string | One or more names. Several names are separated by `,`, `&`, `+`, ` and ` or ` und `; the app counts each name on its own. |
| `activity` | string | What you did. |
| `createdAt` | timestamp | |

Several documents per day are fine.

### `tasks`

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `title` | string | |
| `description` | text | Notes. |
| `status` | string | `todo`, `progress`, `waiting`, `paused`, `stuck` or `done`. |
| `priority` | string | `none`, `low`, `medium` or `high`. An older `urgent` is read as `high`. |
| `area` | string | The `name` of an entry in `settings.main.areas`, or `""`. |
| `plannedFor` | date or `null` | The day the task is planned for. |
| `doneOn` | date or `null` | The day it was done. Set it exactly when `status` is `done`. |
| `subtasks` | list of `{id, title, done}` | `id` is unique within the task, `done` a boolean. |
| `createdAt` | timestamp | Shown as "added on". |

### `periods`: weekly and monthly reviews

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. `week_YYYY-Www` or `month_YYYY-MM` (see below). |
| `kind` | string | `week` or `month`. |
| `start` | date | Monday of the week, or the first day of the month. |
| `end` | date | Sunday of the week, or the last day of the month. |
| `intentions` | list | What you set out to do. Each entry: `{id, text, status, why, carried}`. |
| `worked` | text | What worked. |
| `didnt` | text | What did not. |
| `why` | text | Why it did not. |
| `change` | text | What to change next time. |
| `plan` | text | Notes written when planning the period. |
| `review` | text | Free-form review notes from earlier versions; shown only when not empty. |
| `planBase` | list | Weeks only: the week's plan as committed. Each entry: `{id, ref, date, part}`, the `id` of a `plan` document (or `t:` plus a task id for a task without one), the task id in `ref` or `null`, and where the item stood. |
| `planAt` | timestamp or `null` | Weeks only: when the plan was committed. Missing means not committed. |
| `closedAt` | timestamp or `null` | When the review was closed. `null` means open. |
| `updatedAt` | timestamp | |

An intention is `{"id": "i_1", "text": "Two runs", "status": "partly", "why": "Rain"}`:
`status` is `open` (not yet marked), `done`, `partly` or `dropped`; `why` says
what got in the way; `carried: true` marks one carried over from the period
before.

Weeks are ISO 8601 weeks: they start on Monday, and week 1 is the week that
contains 4 January. The year in the id is the ISO week-year, which differs from
the calendar year around New Year: Monday 29 December 2025 starts
`week_2026-W01`. The week number always has two digits (`week_2026-W07`).

A week's plan is committed when the review of the week before is closed, or
otherwise the first time the app is opened in that week. Items that are not
in `planBase` were added later; a week without `planAt` treats all its items
as planned.

### `plan`: what you set out to do

One document per planned item: a sport session, time with people, a task, an
event, or a routine chore. An item sits on a day or floats in its week, and
within a day in a part of it or in none.

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `kind` | string | `sport`, `people`, `task`, `event` or `routine`. A routine chore only helps to order a day: it never appears in the week view, a review or the log. |
| `title` | string | For `sport` the `name` of a sport. For `task` a copy of the task's title when the row was made, and empty when the to-do was started from the plan; the app always shows the task's own. |
| `ref` | string or `null` | For `task` the `id` of the task, otherwise `null`. |
| `week` | date | The Monday of the week the item belongs to. Required, also when `date` is set. |
| `date` | date or `null` | The day. `null` means "sometime this week". |
| `part` | string or `null` | `m` (morning), `a` (afternoon), `e` (evening), or `null` for no part. |
| `order` | integer | Position among the items of the same part; lower comes first. A fixed `time` sorts before it. |
| `time` | string or `null` | `HH:MM`, only for things with a fixed time. |
| `status` | string | `planned`, `done` or `skipped`. For a `task` only `skipped` is read from here; done comes from the task. |
| `link` | string or `null` | The `id` of the `activities` or `people_log` document that was written when the item was ticked. |
| `createdAt` | timestamp | |
| `updatedAt` | timestamp | |

A task with a `plannedFor` date counts as a planned item of that day even
without a document here. The app writes one the first time the item is placed
in a part, moved or skipped, and keeps `plannedFor` equal to `date` (a skipped
task has `plannedFor: null`, so it does not show as overdue). There is at most
one document per task.

Ticking a `sport` item writes an `activities` document for that day and sport,
ticking a `people` item a `people_log` document with the title as `activity`;
`link` points at it. An activity or people entry that no item links to is
shown as "not in the plan" in weeks that have a committed plan.

### `plan_log`: every change to a planned item

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. |
| `planId` | string | The `id` of the item. |
| `title` | string | The item's title at that moment, so the entry reads on its own. |
| `week` | date | The Monday of the week the item belonged to before the change. |
| `kind` | string | `place` (put into a part, or onto a day from "sometime this week"), `move` (to another day, or back to "sometime this week"), `skip`, `restore` (a skipped item put back). |
| `from` | `{date, part}` or `null` | Where it was. |
| `to` | `{date, part}` or `null` | Where it went. |
| `timing` | string | `ahead` (changed before its day), `day` (on its day) or `after`. |
| `reason` | string | What got in the way. Asked for `move` and `skip`, empty until answered; always empty for `place` and `restore`. Any text: the app offers a fixed list, the reasons typed in before, and a field for a new one. |
| `at` | timestamp | When the change was made. |

Entries are only ever added. Reordering inside a part is not logged.

Nothing is logged while a week's plan is still being made, that is until the
week before it is closed (`closedAt` on its `periods` document) or, without
that, until its Monday is over. A `move` whose `at` is earlier than the
`planAt` of its `week` was made before the plan was committed: the app leaves
it out of the review and out of the days, and an importer should too.

### `goals`: the map

What the to-dos work towards, drawn as a map: me in the middle, an island for
every area, and on each the items that belong to it. Three kinds of document
share the collection.

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Required. The centre has the id `me`; there is at most one. |
| `kind` | string | `me`, `area` or `item`. |
| `title` | string | For `me` the name in the middle, `Me` unless changed. |
| `parent` | string or `null` | An item: the `id` of the area it hangs on, or `me` for a quality or resolution of your own. An area: the `id` of the area it is a part of, or `null` for an island of its own. Not used on `me`. |
| `color` | string | Areas only: `#RRGGBB`. An item is drawn in the colour of its area, and a new part starts with the colour of the area it belongs to. |
| `icon` | string | Areas and items: a symbol name, or `""` to let the app choose one from the title. |
| `why` | string | Items only: why it matters, one line. |
| `notes` | text | `me`: who you are. An area: what it is about. An item: its details. |
| `links` | list of strings | Items only: the `id`s of other items this one connects to, for example the quality a project serves. A connection counts in both directions and is stored on one of the two. |
| `x`, `y` | number or `null` | Where it was put by hand. For an island, its place on the map with me at `0, 0`; for an item or a part of an area, its place measured from the hub it hangs on. `x` grows to the right, `y` downwards, in pixels at normal zoom. Missing or `null`: the app gives it a place from its `order`. |
| `order` | integer | Position among its siblings (the items of one hub, the parts of one area, the islands), from 0. |
| `createdAt` | timestamp | |
| `updatedAt` | timestamp | |

Without a `me` document the centre is simply called "Me" and has no text. An
item whose `parent` is missing or is not an area hangs on me. An area must not
be a part of itself, directly or through its parts. Deleting an area in the
app deletes its items and its parts with it, and takes its items out of every
`links` list; an importer that removes documents should do the same.

### `settings`: one document, `main`

| Field | Type | Meaning |
|-------|------|---------|
| `sportTypes` | list of `{name, color, icon}` | The sport types, in display order. |
| `areas` | list of `{name, color, icon}` | The task areas, in display order. |
| `theme` | `{bg, surface, ink, accent, font, side}` | Four `#RRGGBB` colours, the name of one of the offered fonts, and optionally `side`: the size of the day panel beside the calendar in percent, 76 to 114 (a number, or the same as a string, which is what the app writes). Without it the panel is drawn at 92. |

If `sportTypes` or `areas` is missing or empty, the built-in defaults apply.
An import that contains `settings.main` replaces the whole settings document,
so leave `settings` out of an importer unless you mean to set all three.

## Importing

### In the app

Settings, Schema and data, "Import JSON export". The file goes to the server
in one request. Documents whose id cannot be derived or does not match the
pattern are skipped by the app before sending, and the message says how many
rows were imported.

### With a script

The endpoint is strict where the app is forgiving: if anything in the request
is invalid, nothing is imported and the answer names the first problem.

```sh
BASE=https://<machine>.<tailnet>.ts.net

# sign in (creates a device session; the cookie lands in ./jar)
curl -sS -c jar -H 'X-LifeOS: 1' -H 'Content-Type: application/json' \
     -d '{"password": "your password"}' "$BASE/api/auth/login"

# import
curl -sS -b jar -H 'X-LifeOS: 1' -H 'Content-Type: application/json' \
     --data-binary @export.json "$BASE/api/import"
# -> {"ok":true,"imported":1234}

# sign the script out again
curl -sS -b jar -X POST -H 'X-LifeOS: 1' "$BASE/api/auth/logout"
```

- Every request that changes something needs the header `X-LifeOS: 1`.
- The whole import is one transaction: all of it or none of it.
- A refusal looks like `{"error": "tasks/t 1: ...", "code": "invalid"}` with
  status 400. Status 401 means not signed in, 423 means the session is locked.
- Try an importer against a test install first: `LIFEOS_DATA=/tmp/lifeos-test
  python3 -m lifeos`, run from the `server/` folder, gives you an empty one on
  `http://127.0.0.1:8787`. The session cookie is marked Secure and curl does
  not send such a cookie over plain HTTP, so there you copy the
  `lifeos_session=...` value from the login answer (`curl -i`) and pass it
  yourself with `-H 'Cookie: lifeos_session=...'` instead of `-b jar`.

## The other endpoints

| Request | Does |
|---------|------|
| `GET api/data` | Everything, in the export format (gzip when accepted). |
| `PUT api/data/{collection}/{id}` | Stores one document (the body). Last write wins. |
| `DELETE api/data/{collection}/{id}` | Deletes one document. |
| `POST api/import` | Upserts an export, as above. |
| `GET api/health` | `{"ok": true, "commit": "..."}`; needs no sign-in. |

## Reading the data with SQL

The database is `/var/lib/lifeos/lifeos.db` (SQLite, readable by the `lifeos`
user only). Documents live in one table,
`docs(collection, id, json, updated_at)`, and each collection has a read-only
view with the main fields as columns:

| View | Columns |
|------|---------|
| `v_days` | `date, rating, core, focus, recap, highlight, lowlight, learnings, memory, updated_at` |
| `v_habits` | `id, name, icon, color, sort_order, archived, archived_at, ranges, created_at` |
| `v_habit_log` | `date, habit_id, done, at` |
| `v_sports` | `id, name, type, icon, created_at` |
| `v_activities` | `id, date, sport, note, created_at` |
| `v_people_log` | `id, date, people, activity, created_at` |
| `v_tasks` | `id, title, description, status, priority, area, planned_for, done_on, subtasks, subtask_count, created_at` |
| `v_periods` | `id, kind, start_date, end_date, intentions, worked, didnt, why, change, plan, review, closed_at, updated_at` |
| `v_goals` | `id, kind, title, parent, color, icon, why, notes, links, x, y, sort_order, created_at, updated_at` |
| `v_settings` | `id, sport_types, areas, theme` |

Lists and objects (`ranges`, `subtasks`, `intentions`, `links`, `theme`) come back as
JSON text. For example, the average rating per month:

```sql
SELECT substr(date, 1, 7) AS month, round(avg(rating), 2) AS rating, count(*) AS days
FROM v_days WHERE rating IS NOT NULL GROUP BY month ORDER BY month;
```

## Symbol names

`icon` fields hold one of these names (Material Symbols). The app's font
contains only these, so another name shows nothing:

`alarm`, `archive`, `auto_awesome`, `bedtime`, `bolt`, `brush`, `build`,
`camera_alt`, `celebration`, `chat`, `check_circle`, `checklist`,
`cleaning_services`, `code`, `cottage`, `directions_bike`, `directions_car`,
`directions_run`, `directions_walk`, `downhill_skiing`, `eco`, `edit`,
`emoji_events`, `favorite`, `fitness_center`, `flag`, `flight`, `forest`,
`groups`, `headphones`, `hiking`, `home`, `hotel`, `ice_skating`, `kayaking`,
`kitesurfing`, `landscape`, `language`, `laptop`, `local_cafe`,
`local_florist`, `lunch_dining`, `mail`, `menu_book`, `mic`, `movie`,
`music_note`, `nightlight`, `nordic_walking`, `nutrition`, `palette`, `park`,
`pets`, `phone`, `piano`, `pool`, `psychology`, `restaurant`, `rowing`,
`sailing`, `savings`, `school`, `science`, `self_improvement`,
`shopping_cart`, `skateboarding`, `snowboarding`, `spa`, `sports_bar`,
`sports_basketball`, `sports_esports`, `sports_gymnastics`, `sports_handball`,
`sports_martial_arts`, `sports_soccer`, `sports_tennis`, `sports_volleyball`,
`star`, `sunny`, `surfing`, `terrain`, `theater_comedy`, `timer`,
`travel_explore`, `videocam`, `volunteer_activism`, `water_drop`, `work`,
`yard`.
