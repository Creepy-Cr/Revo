# Database backup

A Railway cron service that runs `backup.sh` once a day. It dumps the `public`
schema, checks that the important tables are in the dump, stores it in a private
bucket and reads it back to compare. A failed run ends with an error.

| Key | Kept for |
| --- | --- |
| `daily/<day of month>.dump` | about a month |
| `monthly/<month>.dump` | about a year |

## Service settings

- Dockerfile path `ops/backup/Dockerfile`, root directory `ops/backup`
- Cron schedule, restart policy Never
- Variables, all by reference: `DATABASE_URL` from the API service, and `BUCKET`,
  `ENDPOINT`, `REGION`, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY` from the bucket

## Restore

Restore into a **new, empty** database, check it, and only then point the API at it.

```sh
pg_restore --no-owner --no-privileges --dbname="$NEW_DATABASE_URL" revo.dump
```

Treasury keys stay sealed inside a dump. They open only with the
`CUSTODY_MASTER_SECRET` that was in use, which is never part of a backup. Keep a
copy of it somewhere safe outside Railway: without it the keys cannot be recovered.
