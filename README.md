# ArrowMatch

ArrowMatch is a mobile-first archery challenge application. Players can use guest sessions or accounts, create and join challenges, play total-score or set-system matches, and read results.

## Documentation

- [Agent rules](AGENTS.md) and [coding conventions](CLAUDE.md)
- Current architecture (`DOCS/architecture.md`) and architecture decisions (`DOCS/decisions/architecture.md`)
- Detailed backend rules (`DOCS/backend-logic.md`) and test map (`DOCS/backend-tests.md`)
- Component behavior records (`DOCS/behavior/README.md`) and [status index](FUNCTIONAL_NOTES.md)
- [Planned product requirements](app_spec.txt)

`DOCS/` is a local folder. It is not in the Git repository, so a new clone does not contain these files.

Source code and configuration define the current behavior. `app_spec.txt` includes planned scope. Check the component record before changing a feature.

## Stack

| Area | Technology |
| --- | --- |
| Backend | Node.js 24.3 or later, Express 5, JavaScript ES modules |
| Database | SQLite for development; PostgreSQL for production |
| Authentication | HS256 JWT access/refresh tokens and bcrypt |
| Realtime | One authenticated WebSocket per user at `/ws/user` |
| Frontend | Classic vanilla JavaScript and CSS; no build step |
| Serving | Express serves `/` and frontend assets under `/static` |

## Local start

Install Node.js 24.3 or later and npm. From the repository root, run:

```bash
./start.sh
```

The script installs locked dependencies, applies database migrations, and starts the server in watch mode.

- Application: <http://localhost:8000/>
- Health: <http://localhost:8000/health>
- Interactive API reference: <http://localhost:8000/docs> with `DEBUG=true`
- OpenAPI contract: `/openapi.json` with `DEBUG=true`

Manual commands:

```bash
cd backend
npm ci
npm run migrate
npm start
```

`npm start` also checks and applies migrations before it opens the listener. The default SQLite path is `backend/arrowmatch.db`. Relative SQLite paths resolve from `backend/`, independent of the shell directory. The Node.js SQLite module is built in; Node.js 24.3 can show its experimental-feature warning.

For server deployment, run `./start_server.sh`. It uses the repository location by default. `APP_DIR` can select another backend directory. Server packages use shared storage at `${NODE_MODULES_ROOT:-$HOME/node_modules}`; `backend/node_modules` is a symbolic link. Existing shared package versions are kept. Direct version conflicts stop installation. Before the first server start, `backend/node_modules` must be absent or a symbolic link. Local development and container installation remain separate. `IP` and `PORT` select the listener address and port. Defaults are `0.0.0.0` and `8000`. The script sets `NODE_ENV=production` when `NODE_ENV` is absent. `APP_ENV` has priority. Use one server process.

Production server access and release preparation are in deployment (`DOCS/deployment.md`).

Build the container from the repository root:

```bash
docker build -f backend/Dockerfile -t arrowmatch .
```

The image uses a non-root user, starts one Node.js process, applies migrations at startup, and checks database health. Local environment files and databases are excluded from the image. Supply production settings through the container environment. Use external TLS termination. Proxy logs must redact the WebSocket token query string.

## Configuration

Set values in `backend/.env` or the process environment. The process environment takes precedence. See [`backend/.env.example`](backend/.env.example).

| Variable | Default | Use |
| --- | --- | --- |
| `APP_ENV` | `development` | `development`, `test`, or `production` |
| `NODE_ENV` | Unset | Used when `APP_ENV` is absent |
| `SECRET_KEY` | Development placeholder | JWT key; production requires a varied non-placeholder value of at least 32 bytes |
| `DATABASE_URL` | SQLite at `backend/arrowmatch.db` | `sqlite:///./arrowmatch.db` or a PostgreSQL URL; legacy `postgresql+psycopg://` is accepted |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` | Unset / `5432` / unset / unset / unset | PostgreSQL connection fields, used when `DATABASE_URL` is absent; TLS uses `verify-full` |
| `DB_SCHEMA` | Unset | Existing PostgreSQL schema; lowercase letters, digits, and underscores, with a letter or underscore first; excludes other schemas from the search path |
| `CORS_ORIGINS` | Localhost origins in development; empty in production | Comma-separated origins; production accepts explicit HTTPS origins |
| `DEBUG` | `false` | Expose `/docs`, `/redoc`, and `/openapi.json` |
| `APP_BASE_URL` | `http://localhost:8000` | Reset-link base URL; production requires HTTPS |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `60` | Access-token lifetime |
| `REFRESH_TOKEN_EXPIRE_DAYS` | `30` | Refresh-token lifetime |
| `PASSWORD_RESET_EXPIRE_MINUTES` | `60` | Reset-link lifetime |
| `PASSWORD_RESET_ENABLED` | `true` | Set to `false` to disable password recovery and start production without SMTP |
| `SMTP_HOST` / `SMTP_PORT` | Unset / `587` | Reset-email server |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | Unset | Optional paired credentials |
| `SMTP_USE_TLS` | `true` | Require STARTTLS. Port `465` always uses implicit TLS. |
| `EMAIL_FROM` | `noreply@arrowmatch.local` | Sender; production requires a real domain |
| `AUTH_RATE_LIMIT` / `AUTH_RATE_WINDOW` | `5` / `900` | Attempts per client IP and window in seconds |
| `GUEST_RATE_LIMIT` | `20` | Guest creations per window |
| `TRUST_PROXY_HOPS` | `0` | Number of trusted reverse proxies. Set `1` behind one hosting proxy. With `0`, all users behind a proxy share one rate limit. Do not set it without a proxy, because clients can then forge their IP address. |
| `BOT_WAIT_SECONDS` | `8` | Delay before the local bot fallback |
| `MATCHMAKING_TIMEOUT` | `30` | Retained compatibility value; no separate server timeout |
| `EXPIRY_CHECK_INTERVAL_SECONDS` | `60` | Expiry-worker interval |
| `MATCH_INACTIVITY_SECONDS` | `172800` | Match inactivity limit, in seconds |
| `IP` / `PORT` | `0.0.0.0` / `8000` | Listener address and port |

Production requires PostgreSQL with one secure `sslmode` value: `require`, `verify-ca`, or `verify-full`. It also requires a strong secret, `DEBUG=false`, and an HTTPS application URL. With password recovery enabled, SMTP with TLS and a real sender address are required. Without SMTP, set `PASSWORD_RESET_ENABLED=false`. Both password recovery routes then return HTTP 503 without changing reset tokens. Cross-origin deployments require explicit HTTPS origins. A same-origin deployment can leave CORS empty. Invalid production settings stop startup.

The migration creates schema version 7 or verifies and upgrades a matching version-5 or version-6 database. It preserves existing row values, enum values, and password hashes. Existing tokens remain valid until password recovery changes the credential version. Unknown versions or schema differences stop migration without deleting data. The Node.js revision is stored in `node_migrations`. See database constraints (`DOCS/decisions/architecture.md`).

## HTTP API

Protected requests use `Authorization: Bearer <access_token>`.

| Area | Routes |
| --- | --- |
| Authentication | `POST /api/guest`, `/api/auth/register`, `/api/auth/login`, `/api/auth/forgot-password`, `/api/auth/reset-password`, `/api/auth/refresh`; `GET /api/auth/me` |
| Profile | `GET/PUT /api/profile`; `GET /api/profile/{user_id}` |
| Challenges | `GET/POST /api/challenges`; `GET /api/challenges/mine`, `/api/challenges/{id}`; `DELETE /api/challenges/{id}`; `POST /api/challenges/{id}/join` |
| Matches | `GET /api/matches/mine/active`, `/api/matches/{id}`, `/api/matches/{id}/status`; `POST /api/matches/{id}/set`, `/score`, `/forfeit` |
| Rematches | `POST /api/matches/{id}/rematch`, `/rematch/accept`, `/rematch/decline`, `/rematch/cancel` |
| Statistics | `GET /api/history`, `/api/ranking`, `/api/ranking/me`, `/api/achievements`, `/api/my-challenges` |

The [OpenAPI contract](backend/src/openapi.json) defines the request and response fields. Runtime request validation is in `backend/src/validation.js`. The backend rule reference (`DOCS/backend-logic.md`) defines state transitions, guards, side effects, recovery, scoring, and rating calculations.

## WebSocket

Connect to `/ws/user?token=<access_token>`. Keep one connection per session. Client types are `ping`, `arrow`, `mm_find`, and `mm_cancel`. Arrow messages carry live previews; score submission uses HTTP. A null arrow value clears a preview. A full `arrows` snapshot supports recovery.

Server events cover challenge changes, match scores and completion, sudden death, rematches, matchmaking, and disconnects. Human `mm_matched` responses include persisted match settings and `challenge_id`. Bot fallback uses `is_bot=true` and remains a local browser simulation. See realtime rules (`DOCS/backend-logic.md`).

`frontend/js/core/ws.js` maps socket messages to `EVENT_TYPES`. Frontend modules use `EventBus`. Server logs record socket actions and event types without tokens or payloads. Client API/socket logs redact sensitive values.

## Verification

From the repository root:

```bash
npm ci --prefix backend
npm test --prefix backend
node --test frontend/tests/*.test.js
npm run check --prefix backend
git diff --check
```

Backend tests use Node.js `node:test` and real local HTTP/WebSocket listeners with isolated SQLite databases. They cover auth, reset links, profiles, challenge filters and guards, both scoring modes, sudden death, rematches, capacity, notifications, matchmaking, expiry, database adoption, restart recovery, production settings, rating, and achievements. Test files and remaining verification limits are in the test map (`DOCS/backend-tests.md`).

SMTP delivery, external TLS/proxy settings, and browser-specific native leave prompts require deployment or device verification. Do not record local databases, secrets, or tokens in Git. Never put secrets in frontend code.
