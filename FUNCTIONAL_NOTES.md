# ArrowMatch behavior status

This index links to current [behavior records](DOCS/behavior/README.md). Planned scope stays in [app_spec.txt](app_spec.txt). The [backend reference](DOCS/backend-logic.md) defines detailed server rules. The [test map](DOCS/backend-tests.md) defines regression coverage.

| Area | Status | Record |
| --- | --- | --- |
| Guest/account auth, optional password recovery, and profiles | Implemented | [Auth and profiles](DOCS/behavior/auth-challenges.md) |
| Public/private challenges, filters, joining, expiry, and capacity | Implemented | [Challenges](DOCS/behavior/auth-challenges.md) |
| Total/set scoring, sudden death, forfeit, and inactivity | Implemented | [Matches](DOCS/behavior/matches.md) |
| User sockets, stored human matchmaking, local bot fallback, and rematches | Implemented | [Realtime](DOCS/behavior/realtime.md) |
| History, rating, achievements, and mobile presentation | Implemented | [Statistics and client](DOCS/behavior/stats-client.md) |
| Node.js runtime, shared server packages, schema adoption, startup guards, and local server tests | Implemented | [Operations](DOCS/behavior/operations.md) |
| Scheduled start semantics | Partial | Joining starts the match immediately; see [challenges](DOCS/behavior/auth-challenges.md). |
| Non-target disciplines | Partial | Enum values exist, but only `target` supports play; other joins fail with HTTP 501. |
| Account deletion/reset | Planned | Requirement in [app_spec.txt](app_spec.txt); no route or UI flow. |
| Older or structurally different database adoption | Partial | Matching version-5 and version-6 schemas can be upgraded to version 7; other legacy schemas require an explicit migration. See [decisions](DOCS/decisions/architecture.md). |
| Automated regression coverage | Partial | Server HTTP/WebSocket flows and database guards are covered. Client state rules have unit tests. Full browser/device coverage remains incomplete. See [test map](DOCS/backend-tests.md). |

Implementation status does not imply that every browser or deployment configuration has been tested. Check each component's remaining limits before changing its behavior.
