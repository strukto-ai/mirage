# wandb fake data

Written by hand: this fake has no `schema.prisma`, so `pnpm run world readme` skips it.
`store.ts` holds the types these tables follow.

A world is a folder of JSONL files, one file per table and one row per line:

```
<fixture root>/wandb/<world>/<table>.jsonl
```

The fake reads a world once, when it starts, and serves it read-only.

| File | Rows |
| --- | --- |
| `viewer.jsonl` | One row: the signed-in user, as the `viewer` query answers it |
| `projects.jsonl` | One row per project |
| `runs.jsonl` | One row per run, in the order its project lists them |
| `lineage.jsonl` | One row saying where the data came from; the fake does not read it |

## `projects.jsonl`

Key `entity`, `name`.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `entity` | string | yes | |
| `name` | string | yes | |
| `internalId` | string | yes | |
| `createdAt` | string | yes | RFC 3339 |
| `readOnly` | bool | yes | |
| `description` | string | yes | |
| `sweeps` | object | yes | Each sweep's fields under its name |

## `runs.jsonl`

Key `entity`, `project`, `name`. A run of a project `projects.jsonl` has no row for is refused.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `entity` | string | yes | `projects.jsonl` `entity` |
| `project` | string | yes | `projects.jsonl` `name` |
| `name` | string | yes | The run's id in its URL |
| `displayName` | string | yes | |
| `state` | string | yes | |
| `createdAt` | string | yes | RFC 3339 |
| `config` | object | yes | Each key holds `{"value": ...}` |
| `summaryMetrics` | object | yes | |
| `files` | object | yes | Each file under its name: `text` or `base64`, `repeat`, `mimetype`, `updatedAt` |
| `history` | list | no | One object per step; `historyCount` makes that many rows when it is absent |
| `historyCount` | int64 | no | |
| `historyKeys` | object | no | |
| `singleStepHistoryEmpty` | bool | no | |
| `id` | string | no | |
| `tags` | list | no | |
| `sweepName` | string | no | |
| `group` | string | no | |
| `jobType` | string | no | |
| `commit` | string | no | |
| `readOnly` | bool | no | |
| `heartbeatAt` | string | no | RFC 3339 |
| `description` | string | no | |
| `notes` | string | no | |
| `user` | object | no | `id`, `name`, `username`, `email` |
| `systemMetrics` | object | no | |
