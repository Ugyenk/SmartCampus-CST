# Architecture decision records

One file per decision that was hard to make and would be expensive to reverse.
Each records the alternatives that were rejected, because a decision without
its rejected alternatives is just an assertion.

| # | Decision | Status |
|---|---|---|
| [0001](0001-microservices-over-monolith.md) | Microservices rather than a modular monolith | Accepted |
| [0002](0002-database-per-service.md) | A database per service | Accepted |
| [0003](0003-three-languages.md) | Three languages, no more | Accepted |
| [0004](0004-seat-limit-concurrency.md) | Row locking for the seat limit | Accepted |
| [0005](0005-rabbitmq-as-broker.md) | RabbitMQ as the broker | Superseded — HTTP bus in deployment (see note) |
| [0006](0006-serverless-platform.md) | OpenFaaS, self-hosted | Accepted |
| [0007](0007-no-frontend-framework.md) | No frontend framework | Accepted |
