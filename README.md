# UUcars Marketplace

UUcars is an independently designed and developed full-stack portfolio project
that models a C2C used-car marketplace. It combines an ASP.NET Core API, a React
frontend and an Azure production deployment.

## Implemented capabilities

**Buyers and sellers**

- Register with email or Google, verify the email address and reset a forgotten
  password
- Browse published cars with brand search, price and year filters, sorting and
  pagination
- Save favourite cars and message a seller about a car; the seller chooses the
  buyer and confirms the sale, and purchases and sales are tracked as completed
  deals
- Exchange messages in a conversation, with an inbox, unread counts, a Messages
  menu and a docked chat window
- Review the seller after a completed purchase, and see seller ratings on car
  pages and on public seller profiles
- List a car as a draft with photos, then submit it for review before it is
  published
- Edit a published listing, withdraw it or mark it sold elsewhere
- Receive notifications in real time

**Administration**

- Approve listings, reject or take them down with a reason, and remove cars, with
  an audit log of administrative actions
- View marketplace statistics, trends and brand distribution

**Engineering**

- Role-based authorisation, ownership checks, rate limiting and security headers
- Backend unit and integration tests, frontend component tests and Playwright
  end-to-end journeys in CI
- Docker-based local infrastructure and CI-gated delivery to Azure

## Architecture

A React single-page application calls an ASP.NET Core Web API, which uses SQL
Server, Redis, Hangfire, SignalR, Cloudflare R2 and Resend. The frontend is
hosted on Azure Static Web Apps and the API on Azure Container Apps. See
[System architecture](docs/technical/architecture.md) for the components,
technologies, data model and routes.

## Get started

The local system requires the .NET 10 SDK, Node.js 24 and a Docker-compatible runtime.
The API, SQL Server and Redis run through Docker Compose using an ignored root
`.env` file. The frontend runs locally with an ignored `.env.local` file.

Follow [Local development](docs/technical/local-development.md) for complete
configuration and startup instructions.

## Documentation

| Document | Purpose |
|---|---|
| [System architecture](docs/technical/architecture.md) | Current application structure, responsibilities, data model and principal routes |
| [Database schema](docs/technical/database-schema.md) | Current fields, indexes, relationships, delete behaviour and migration history |
| [Local development](docs/technical/local-development.md) | Prerequisites, secrets, infrastructure and startup |
| [Testing and quality checks](docs/technical/testing.md) | Local backend, frontend and end-to-end validation |
| [Production delivery](docs/technical/production-delivery.md) | Implemented hosting, CI/CD and production configuration boundaries |
| [Development workflow](docs/technical/development-workflow.md) | Branch, integration and release responsibilities |
| [V1 design](docs/design/v1.md) | Original MVP scope and implementation sequence |
| [V2 design](docs/design/v2.md) | Full-stack frontend and first production-deployment scope |
| [V3 design](docs/design/v3.md) | Performance, security, testing, real-time, delivery and interface-consistency scope |
| [V4 design](docs/design/v4.md) | Conversation-based transactions, messaging, listing lifecycle, account settings and vehicle attribute scope |
