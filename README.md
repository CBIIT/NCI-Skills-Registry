# NCI Application Registry

Static dashboard and application inventory for the NCI Skills Registry.

## Run locally

From the repository root, start a local HTTP server:

```sh
python3 -m http.server 8000
```

Open the dashboard at `http://localhost:8000/` or the startup baseline at
`http://localhost:8000/hello-world.html`.

The Hello World route is intentionally separate from the dashboard so startup
plumbing can be verified without replacing the existing application.

## Application cards

Open `http://localhost:8000/cards.html` to see a card for every registered
application, with links to its repository, app, and dashboard. When an app has
a `dashboardApiUrl` in `registry.json`, its card also shows live summary data
from that API. Register the URL only after verifying that the deployed
`/api/dashboard` endpoint returns a valid schema version 1 payload.

Some dashboard APIs allow requests only from the deployed registry origin
(`https://cbiit.github.io`). Those cards will show "Unavailable" when the
registry is served locally.

## Health checks

The [Publish GitHub Pages](.github/workflows/pages.yml) workflow runs every 15
minutes, as well as on each push to `main` and on demand. It runs
[health-check.mjs](health-check.mjs), which checks every app and publishes the
latest results with the site as `health.json`. Results are never committed and
no history is kept. The Applications table, Health chart and App cards read that
file.

Each app chooses its check in [registry.json](registry.json):

- **`healthCheckUrl`** (type `http`, the default): a `GET` request with a
  10-second timeout and one retry on connection failure. A `2xx` response is
  healthy unless its JSON `status` reports a problem. Other HTTP responses are
  degraded, and no response is "not responding". A `403` that AWS API Gateway
  itself returns (`ForbiddenException`, for example from a firewall) is
  "blocked": the request never reached the app, so it is neither healthy nor
  unhealthy.
- **`"healthCheckType": "github-pages"`**: for private GitHub Pages sites, which
  send every visitor to GitHub sign-in. The app is healthy when the newest
  finished deployment to its repository's `github-pages` environment succeeded
  within `healthCheckMaxAgeHours` (7 days if omitted). Set the limit to match
  how often the site is redeployed. An older successful deployment is degraded.

Cloud One non-production API Gateway apps currently show as blocked. Cloud One
attaches a centrally managed WAF to those stages, and it rejects requests from
the GitHub-hosted runners that run the checks, even when the app is healthy.
Apps moving to production must allow the health check through.

GitHub can start scheduled runs late or skip them. When the latest results are
more than 60 minutes old, or `health.json` is missing (for example, when the
site is served locally), the registry shows health as out of date or unknown,
never as healthy.

### Credentials for GitHub Pages checks

`github-pages` checks need read access to deployments in each app's repository.
Without it, those apps show as unknown. Use a GitHub App installed on those
repositories with the **Deployments: read** permission only, and set:

- repository variable `HEALTH_CHECK_APP_ID`
- repository secret `HEALTH_CHECK_APP_PRIVATE_KEY`

Each run creates a one-hour installation token that can only read deployments
on the repositories that use `github-pages` checks. If an app can't be used, a
fine-grained token with **Deployments: read** on those repositories can be
stored as the `HEALTH_CHECK_TOKEN` secret instead.

To run the checks and tests locally (Node.js 20 or later):

```sh
npm run health-check   # writes health.json; set HEALTH_CHECK_GITHUB_TOKEN for github-pages checks
npm test
```

## Application expiration

Deployed apps must record `expiresOn` in [registry.json](registry.json) as
`YYYY-MM-DD`. The cutoff is 00:00 UTC on that date. The application table and
cards show the recorded date. Pre-deployment entries may record a target date.

Development, QA, and Stage dates must be no more than 30 days ahead when set or
renewed, and production dates no more than five calendar years ahead. Update the
registry when the deployment's expiration date changes. A registry date does not disable the
app: where enforcement has not been verified, the recorded date is a target.
