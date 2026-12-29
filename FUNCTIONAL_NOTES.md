# ArrowMatch behavior status

This index links to current behavior records (`DOCS/behavior/README.md`). Product requirements stay in [app_spec.txt](app_spec.txt). Open bugs, planned work, and unfinished checks are in the project issue tracker, not in this file. The backend reference (`DOCS/backend-logic.md`) defines detailed server rules. The test map (`DOCS/backend-tests.md`) defines regression coverage. `DOCS/` is a local folder and is not in the Git repository.

| Area | Status | Record |
| --- | --- | --- |
| Guest/account auth, optional password recovery, and profiles | Implemented | Auth and profiles (`DOCS/behavior/auth-challenges.md`) |
| Public/private challenges, filters, joining, expiry, and capacity | Implemented | Challenges (`DOCS/behavior/auth-challenges.md`) |
| Total/set scoring, sudden death, forfeit, and inactivity | Implemented | Matches (`DOCS/behavior/matches.md`) |
| User sockets, stored human matchmaking, local bot fallback, and rematches | Implemented | Realtime (`DOCS/behavior/realtime.md`) |
| History, rating, achievements, and mobile presentation | Implemented | Statistics and client (`DOCS/behavior/stats-client.md`) |
| Node.js runtime, shared server packages, schema adoption, startup guards, and local server tests | Implemented | Operations (`DOCS/behavior/operations.md`) |

Implementation status does not imply that every browser or deployment configuration has been tested. Check each component's remaining limits and the open issues before changing its behavior.
