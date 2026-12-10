# locations-webhook

Receives a Zesty.io locations-model webhook and rebuilds the full locations JSON from a
Parsley endpoint, writing it straight into a Zesty view file. Delete and publish events
publish the rebuilt view immediately; update/save events only update the draft. Rebuilds
are debounced so a burst of changes collapses into one rebuild.

Runs two ways from the same handler (`src/webhook-handler.js`):
- Locally as a long-lived Express server (`src/webhook-server.js`), via `npm start`.
- As a Cloud Functions (2nd gen) HTTP function (`index.js`), for deployment.

## One-time GCP setup

1. Enable the required APIs on the target project:
   ```
   gcloud services enable cloudfunctions.googleapis.com cloudbuild.googleapis.com run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com --project=PROJECT_ID
   ```
2. Create the secret the function needs (value comes from the existing `.env`). Use `printf %s`
   so no trailing newline ends up in the secret:
   ```
   printf %s "$TOKEN" | gcloud secrets create locations-webhook-dev-token --project=PROJECT_ID --data-file=-
   ```
3. Grant the Cloud Functions runtime service account access to that secret (the default
   compute service account unless you've set a custom one):
   ```
   gcloud secrets add-iam-policy-binding locations-webhook-dev-token --project=PROJECT_ID --member="serviceAccount:PROJECT_NUMBER-compute@developer.gserviceaccount.com" --role="roles/secretmanager.secretAccessor"
   ```

## Deploying

1. Copy `deploy.config.example.json` to `deploy.config.json` (gitignored) and fill in:
   - `projectId`, `region`
   - `envVars` - the non-secret values from your `.env` (`INSTANCE_ZUID`,
     `LOCATIONS_ENDPOINT_PATH`, `LOCATIONS_LIVE_DOMAIN`, `LOCATIONS_PREVIEW_DOMAIN`,
     `LOCATIONS_VIEW_ZUID`, `LOCATIONS_VIEW_DEV_ZUID`, etc.)
   - `secrets` - left as-is unless you named the Secret Manager secrets differently
2. `npm install`
3. `npm run deploy`

`npm run deploy` runs `scripts/deploy.js`, which:
- Deploys via `gcloud functions deploy --gen2`.
- Then runs `gcloud run services update --no-cpu-throttling` on the resulting Cloud Run
  service. **This step isn't optional.** `webhook-handler.js` responds to the webhook
  immediately (`res.status(202)`) and keeps working afterwards (`triggerRebuild`). Cloud Run
  freezes a container's CPU the instant a response is sent unless CPU is always-allocated -
  without `--no-cpu-throttling`, the rebuild can be silently killed mid-flight.

The deploy also pins `max-instances=1` / `concurrency=1` by default. `locations-sync.js`
debounces in-memory (`lastRunAt`/`inFlight`), which only works correctly within a single
instance - see the comment in that file. Keeping it to one instance makes the debounce behave
like it does today under `npm start`. It's still not perfectly durable (a cold start after
scale-to-zero resets `lastRunAt` to 0), but that only risks an extra rebuild, never a skipped
one.

After the first deploy, point the Zesty webhook at the printed Cloud Run URL instead of the
old server's address.

## Fetching the source in pages

The source view (`webengine/views/generate-locations.json`) holds ~3,500 locations, too many
to render in one request before the gateway times out. Each rebuild fetches it in pages with
`?skip=N&limit=PAGE_SIZE` (plus a `_cb` cache-buster), stops at the first page shorter than
the page size, joins the pages, drops repeated items by `zuid` (keeping the first) and validates
the full array before writing anything. The view sorts by `zuid` so page boundaries stay stable
between requests; the dedupe covers an item published or deleted mid-run shifting another one
across a boundary. Without `skip`/`limit` the view still returns every item (now in `zuid`
order), so other consumers are unaffected.

Optional env vars (in `envVars`):
- `LOCATIONS_PAGE_SIZE` - items per page. Default `250`. At most 100 pages are fetched per
  run; hitting that cap fails the run.
- `LOCATIONS_FETCH_TIMEOUT_MS` - timeout for each page request. Default `60000` (60s).
- `LOCATIONS_FETCH_MAX_RETRIES` - attempts per page on a timeout or 502/503/504. Default `3`.
- `LOCATIONS_FETCH_RETRY_DELAY_MS` - backoff base, multiplied by the attempt number. Default `15000`.

If any page still fails after its retries, the whole run fails and no view is written.
`LOCATIONS_ENDPOINT_PATH` may start with or without `/` and may carry its own query string
(e.g. `zpw`); the domain and path are joined with exactly one `/`.

Each run logs one structured JSON line: on success
`{"severity":"INFO","event":"locations_rebuilt","action":...,"count":...,"pages":...,"duplicates":...,"publish":...}`
(`duplicates` is how many repeated zuids were dropped), on failure
`{"severity":"ERROR","event":"locations_rebuild_failed","action":...,"page":...,"message":...}`
(`page` is the 0-based index of the page that failed, or `null` if the failure wasn't a page
fetch; a failed view write names the view ZUID and HTTP status in `message`). URLs, query
strings, `zpw` and tokens are never logged.

All logs go to stdout/stderr (Cloud Logging); file logging (the old `logs/` folder) was
intentionally removed because writing files inside the Cloud Run container failed.

## Local testing against the Cloud Functions runtime

```
npm run start:function
```

Starts `functions-framework` on port 3000 using `index.js`, loading `.env` the same way
`npm start` does. POST a sample payload to `http://localhost:3000/`.
