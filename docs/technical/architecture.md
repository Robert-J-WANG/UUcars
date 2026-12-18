# System architecture

UUcars is a React single-page application backed by an ASP.NET Core Web API. The
production system uses managed Azure hosting together with external identity,
object storage and email services.

```mermaid
flowchart LR
    Browser["React SPA<br/>Azure Static Web Apps"]
    API["ASP.NET Core API<br/>Azure Container Apps"]
    SQL["Azure SQL Database"]
    Redis["Redis<br/>local container / Upstash"]
    R2["Cloudflare R2"]
    Email["Resend"]
    Jobs["Hangfire"]
    Insights["Application Insights"]
    Google["Google Identity Services"]

    Browser -->|"HTTPS / REST"| API
    Browser <-->|"SignalR"| API
    Browser <-->|"OIDC sign-in"| Google
    API -.->|"ID Token verification"| Google
    API --> SQL
    API --> Redis
    API --> R2
    API --> Email
    API --> Jobs
    Jobs --> SQL
    API --> Insights
```

## Backend responsibilities

The API follows a Controller–Service–Repository structure:

```text
HTTP request
→ Controller
→ Service business rules
→ Repository or external-service adapter
→ EF Core, Redis, R2, Resend or SignalR
→ ApiResponse<T>
```

Controllers handle transport concerns, Services enforce business rules, and
Repositories contain the main database query and persistence behaviour.
`AdminCarService` also queries audit logs directly through `AppDbContext`, and
`OrderService` uses the context for transaction boundaries. External-service
adapters isolate integrations such as email, object storage and identity-token
verification.

## Frontend responsibilities

The frontend keeps route definitions centralised and separates route-level pages,
shared components, API modules, server state and authentication state. The Axios
client attaches access tokens and handles shared transport failures; feature API
modules unwrap the established response envelope.

Access tokens stay in Zustand memory; only the user profile is persisted in
localStorage. Refresh tokens travel in HttpOnly cookies. Signing out from the
account menu clears the TanStack Query cache, so one user's conversations and
orders are not shown to the next user of the same browser. The notification bell combines the
unread-notification API with SignalR `ReceiveNotification` events.

Session restoration does not block rendering. `AuthInitializer` starts the
refresh request and renders the layout immediately, so a cold API start shows
the page rather than a blank screen. Only the places that depend on the result
read `isInitializing`: the route guards, the account area of the header and the
vehicle detail query, which is held back until the token is known.
`LoadingState` is the shared waiting indicator and adds an explanation after
five seconds.

Create/edit, Admin and Google sign-in components use React lazy imports with
Suspense and route Error Boundaries. The hero image is eager/high priority;
selected off-screen cards and thumbnails use lazy loading. Bundle analysis is
opt-in, not part of every production build.

### Public pages

| Route | Purpose |
|---|---|
| `/` | Entry page: brand search, brand and budget shortcuts, a carousel of the latest listings, platform features and a seller call to action. Every entry leads to `/cars` with the matching query parameters. |
| `/cars` | Full results with filters, sort and pagination. All three are held in URL parameters, so a refresh or a shared link keeps them. |
| `/cars/:id` | Vehicle detail with the seller's rating, same-brand suggestions and a link back to the previous results. The owner sees the actions for the listing's status, a buyer can save the car or contact the seller, and a signed-out visitor is asked to sign in. |
| `/sellers/:id` | Public seller profile with joining date, rating breakdown and each review with its vehicle. |

Authenticated pages cover listing creation and editing, the profile area
(listings, favourites, purchases and sales), the Messages inbox and conversation
pages, and the Admin area. Purchases and sales list completed deals only; buyers
review the seller of a completed purchase from the purchases list. The edit page
accepts the signed-in seller's own drafts and published listings. Saving a published listing returns to the
page the seller came from; a draft stays open so photos can be added and the
listing submitted.

The Admin area has a dashboard, the pending-review queue and `/admin/cars`, which
lists cars by status (`status` URL parameter). Rejecting and taking down a
listing open the same reason dialog.

### Conversations and messaging

| Route | Purpose |
|---|---|
| `/messages` | Inbox of every conversation the user takes part in, filtered by role (`role` URL parameter) and paginated. |
| `/messages/:id` | One conversation: the car, the other party, the status, the messages and a reply box. Closing a conversation and, for the seller, selling to this buyer are confirmed here. |

- `ConversationThread` shows and sends the messages of one conversation and marks
  the other party's messages as read. The conversation page and the chat window
  share it.
- `ConversationRow` is one conversation in a list: the other party and the car,
  a preview of the latest message (prefixed `You:` when the user sent it), its age
  and an unread marker. The inbox and the Messages menu share it.
- `MessagesMenu` is the header icon beside the notification bell. It shows the
  user's total unread count and, on viewports of 768px and wider, a list of the
  latest conversations; below that width it links to the inbox. Admins do not
  see it.
- `ChatWindow` is a window docked at the bottom right of the page on viewports
  of 768px and wider. Choosing a conversation from the Messages menu, the vehicle
  page or the first-message dialog opens it there and leaves the current page in
  place; below that width the conversation page opens instead. It can be
  expanded to the conversation page and minimised back to the page it was
  expanded from. The layout renders the window, while the pages and menus that
  open it are rendered elsewhere, so its open state is a Zustand store
  (`chatStore`); `useOpenConversation` chooses the window or the page.
- `ContactSellerButton` on the vehicle page and on saved cars shows Contact
  seller, which opens a dialog for the first message, or View conversation when
  the signed-in buyer already has an open conversation about that car. A seller
  reaches the conversation that completed a sale with View conversation on the
  sold car.

Messages are read through TanStack Query. They refresh after a send and, once
the cached data is stale, when the page regains focus; the chat window also
re-reads its conversation every 15 seconds while it is open. Messages are not
pushed over SignalR. The header's unread total follows the same refresh rules and
is also refreshed after a conversation is read.

### Shared presentation components

| Component or module | Responsibility |
|---|---|
| `CarCard` and `CarGrid` | One vehicle card for every listing view. Pages pass a `badge`, `actions` and `linkToDetail`; actions sit outside the card link. |
| `ListingActions` | The owner's actions for a draft, published or sold car, shared by My Listings and the vehicle page. Deleting, withdrawing and marking sold are confirmed first. |
| `ReasonDialog` | The required reason for an Admin rejection or take-down. |
| `OrderRow` and `OrderList` | One completed-deal row for purchases and sales, chosen by `perspective`; `OrderList` also frames the conversation lists. |
| `StatusBadge` | One label and colour per vehicle and order status. |
| `CarThumbnail` | Cover image with lazy loading and a shared placeholder. |
| `AuthPageLayout` | Shared shell for the sign-in, registration, password and email verification pages. |
| `lib/format.ts` | New Zealand formats for prices, mileage, dates and listing age. API timestamps without a time zone are parsed as UTC. |
| `lib/carSort.ts` | Reads the `sort` URL parameter and falls back to the default for unknown values. |

### Interface conventions

Colours, radii, shadows and fonts are registered as Tailwind theme tokens in
`src/index.css`, and components use the generated utilities rather than inline
styles. The same file defines the `page-title`, `section-title`, `card-title`,
`eyebrow` and `price` utilities. Element base styles sit in `@layer base` so
utilities can override them.

- **Buttons:** the key action on each page uses the brand `accent` variant;
  secondary actions use `outline`; destructive actions use `danger`. Buttons
  repeated on every row of a list are not brand red. Links styled as buttons use
  the shared `Button` with `asChild`.
- **Type:** DM Serif Display is loaded at weight 400 only and is never bolded.
  Prices use the `price` utility.
- **Surfaces:** panels use solid backgrounds and an 8px radius. Gradients are
  used only as overlays on images.
- **Icons:** navigation and highlight icons use the brand colour, supporting
  details follow the surrounding text, icons inside buttons follow the button
  text, and ratings and errors use the semantic `warning` and `danger` colours.

## Technology overview

| Area | Technologies |
|---|---|
| Backend | ASP.NET Core 10, C#, Entity Framework Core 10, SQL Server |
| Authentication | JWT Bearer authentication, refresh-token rotation, Google OpenID Connect, ASP.NET Core PasswordHasher |
| Frontend | React 19, TypeScript 6, Vite 8, React Router 7 |
| UI | Tailwind CSS 4, shadcn/ui, Radix UI, Lucide React, Embla Carousel, Recharts, dnd-kit |
| State and data | Zustand, TanStack Query 5, Axios |
| Forms | React Hook Form, Zod |
| Infrastructure | Redis, Hangfire, Cloudflare R2, Resend, SignalR |
| Observability | Serilog, Azure Application Insights |
| Testing | xUnit, WebApplicationFactory, Testcontainers, Vitest, React Testing Library, Playwright |
| Delivery | Docker, Docker Compose, GitHub Actions, GHCR, Azure Container Apps, Azure Static Web Apps, Azure SQL Database |

## Repository layout

```text
UUcars/
├── UUcars.API/                 ASP.NET Core API
│   ├── Controllers/
│   ├── Services/
│   ├── Repositories/
│   ├── Entities/
│   ├── DTOs/
│   ├── Configurations/
│   ├── Migrations/
│   ├── Middleware/
│   ├── Extensions/
│   └── Hubs/
├── UUcars.Tests/               Backend unit and integration tests
├── uucars-web/                 React application and end-to-end tests
├── docs/design/                Version design proposals
├── docs/technical/             Current technical references
├── .github/workflows/          CI/CD workflows
├── Dockerfile
├── docker-compose.yml
└── UUcars.sln
```

## Data model

The current EF Core model contains Users, Cars, CarImages, Favorites, Orders,
Messages, Reviews, RefreshTokens, ExternalLogins, AuditLogs and Notifications. EF Core
Migrations and `AppDbContextModelSnapshot` are the authoritative definition.

See [Database schema](database-schema.md) for fields, indexes, relationships,
delete behaviour and the migration timeline.

## Principal API routes

Application controller responses normally use `ApiResponse<T>`. Framework
authentication/validation responses, the development-only verification helper,
SignalR and the Hangfire HTML Dashboard do not all use that envelope.

| Area | Routes |
|---|---|
| Authentication | `POST /auth/register`, `POST /auth/login`, `POST /auth/google`, `POST /auth/refresh`, `POST /auth/logout` |
| Account recovery | `GET /auth/verify-email?token=...`, `POST /auth/resend-verification`, `POST /auth/forgot-password`, `POST /auth/reset-password` |
| Current user | `GET /users/me`, `PUT /users/me` |
| Vehicles | `GET /cars`, `GET /cars/{id}`, `POST /cars`, `PUT /cars/{id}`, `DELETE /cars/{id}`, `POST /cars/{id}/submit`, `POST /cars/{id}/withdraw`, `POST /cars/{id}/sold-elsewhere`, `GET /cars/my-listings` |
| Vehicle images | `POST /cars/{id}/images`, `POST /cars/{id}/images/batch`, `PUT /cars/{id}/images/reorder`, `DELETE /cars/{id}/images/{imageId}` |
| Favourites | `GET /favorites`, `GET /favorites/{carId}`, `POST /favorites/{carId}`, `DELETE /favorites/{carId}` |
| Conversations (orders) | `POST /orders`, `GET /orders/{id}`, `POST /orders/{id}/cancel`, `POST /orders/{id}/close`, `POST /orders/{id}/complete`, `GET /orders/my-conversations`, `GET /orders/my-purchases`, `GET /orders/my-sales`, `GET /orders/unread-count`, `GET /orders/open-conversation?carId=...` |
| Messages | `GET /orders/{orderId}/messages`, `POST /orders/{orderId}/messages`, `POST /orders/{orderId}/messages/read` |
| Reviews | `POST /reviews`, `GET /reviews/seller/{id}` |
| Notifications | `GET /notifications`, `PUT /notifications/{id}/read`, `PUT /notifications/read-all` |
| Admin | `GET /admin/stats`, `GET /admin/cars?status=...`, `GET /admin/cars/pending`, `POST /admin/cars/{id}/approve`, `POST /admin/cars/{id}/reject`, `POST /admin/cars/{id}/take-down`, `DELETE /admin/cars/{id}`, `GET /admin/audit-logs` |
| Hangfire Dashboard | `/admin/hangfire/*` (Admin only) |
| SignalR | `/hubs/notification` |

`GET /notifications` returns the current user's unread notifications, not all
notification history. `GET /cars` searches the `Brand` field using substring
matching and accepts price/year filters; it is not title/model full-text search.
Its `sort` parameter accepts only `newest` (the default), `price-asc`,
`price-desc` and `year-desc`; any other value returns 400. Equal prices or years
are ordered by listing date so pages stay stable.

Order responses include `carCoverImageUrl`, `carStatus`, `hasReview`, the latest
message (`lastMessage`, `lastMessageAt`, `lastMessageSenderId`) and the caller's
`unreadCount`. For a page of orders the review flags, latest messages and unread
counts are each loaded with one query. `my-purchases` and `my-sales` accept an
optional `status`; without it they return every status. `GET /reviews/seller/{id}` returns
the seller's name, joining date, average rating, review count and reviews, each
with the title of the reviewed vehicle; it returns 404 for an unknown seller.
`ReviewService` still enforces that only the buyer of a completed order can
review it, once.

`GET /auth/test-verification-token?email=...` is a test helper available only in
Development and E2E; it returns 404 in Production and must not be exposed as a
production account-recovery endpoint.

Interactive Scalar documentation is available at
`http://localhost:5065/scalar/v1` with the native `http` Development profile.
The default Compose API uses Production on port 8080 and does not expose Scalar.

## Listing lifecycle

The vehicle statuses are `Draft`, `PendingReview`, `Published`, `Sold` and
`Deleted`. The rules live in `CarService` and `AdminCarService`.

| From | To | Who and how |
|---|---|---|
| `Draft` | `PendingReview` | The seller submits it. |
| `PendingReview` | `Published` | An Admin approves it. |
| `PendingReview` | `Draft` | An Admin rejects it with a reason. |
| `Published` | `Draft` | The seller withdraws it, or an Admin takes it down with a reason. |
| `Published` | `Sold` | The seller sells to the buyer of a conversation, or marks it sold elsewhere. |
| `Draft` | `Deleted` | The seller deletes it. |
| Any | `Deleted` | An Admin removes it. |

- The seller edits the details and images of a draft or a published listing. A
  published listing is not reviewed again. Sold listings cannot be edited or
  deleted by the seller.
- Withdrawal, take-down, sale elsewhere and Admin removal close every open
  conversation about the car through `ListingConversationCloser`. The car and
  the conversations are written in one save, and buyers are notified after it
  succeeds.
- A save that meets a newer `RowVersion` returns 409. Image operations write
  only `CarImages` and are not covered by that check.
- Edits and transitions that affect a published listing clear the published-list
  cache.
- A rejection or take-down reason is required, at most 150 characters. It is
  sent to the seller and recorded in the audit log; the car row does not store
  it. Buyers are told only that the car is no longer available.
- `saleConversationId` is returned only on the owner's own listing list and
  vehicle detail, for a car sold to a buyer. Public, favourite and Admin
  responses leave it null.
- Listing notifications use `CarApproved`, `CarRejected` and `ListingTakenDown`,
  with the car Id as `relatedId`. Buyers receive `ListingWithdrawn` or
  `ConversationClosed`, with the conversation Id.

## Conversations

An order is a conversation between a buyer and the seller of a car, and records
the sale when it is completed. The rules live in `OrderService` and
`MessageService`:

- A buyer starts a conversation on a published car with a first message
  (`POST /orders`). The car is unchanged and other buyers can start their own.
  A buyer has at most one open conversation per car: the service checks first
  and returns 409, and the filtered unique index
  `IX_Orders_CarId_BuyerId_Pending` rejects concurrent duplicates.
- The buyer closes a conversation with `cancel` and the seller with `close`;
  neither changes the car. A conversation is also closed when its car leaves
  `Published` without being sold to that buyer.
- While a conversation is open, order responses return the car's current listing
  price; a completed or closed one returns the price stored on the order.
- The seller sells to one buyer with `complete`. In one save the chosen order
  becomes `Completed` at the car's current listing price, the car becomes
  `Sold` and every other open conversation about the car is closed. The car's
  `RowVersion` guards against concurrent changes, and the published-list cache
  is cleared after the save succeeds.
- Only the buyer and the seller of a conversation can read it, send messages or
  mark messages read; an Admin cannot. A closed conversation is read-only, a
  completed one still accepts messages. The sender comes from the signed-in user
  and the conversation from the path. Message writes use the `Write` rate-limit
  policy, bodies are limited to 1000 characters and stored as text, and message
  text is never logged.
- Conversation notifications use the types `NewOrder`, `OrderCancelled`,
  `ConversationClosed`, `ListingWithdrawn` and `SaleConfirmed`; `relatedId` is
  the conversation Id and the frontend opens `/messages/:id`.
- `GET /admin/stats` reports `monthlyOrders` as the orders completed in the
  current month, by completion time, and `monthlyRevenue` as the sum of their
  prices. The platform does not handle payments, so the sum is the listed price
  of the cars sold.

## Caching and background work

Published-list queries cache for 60 seconds, keyed by their filters, page and
sort option, the pending-review queue for 30
seconds and the complete Admin statistics response for five minutes. Listing
mutations invalidate the affected published/pending prefixes. Admin statistics
expire by TTL; they are not immediately invalidated by every write.

Redis cache read/write failures are caught and database-backed reads can
continue. This does not mean every Redis startup failure is tolerated: the
connection multiplexer is constructed when the cache service is resolved.

Hangfire runs in the API process with SQL Server storage. Its worker and
Dashboard are disabled in Testing and E2E. The production worker pauses if the
API scales to zero; it is not an independent scheduler that wakes the API.

## Google identity boundary

The API verifies the Google ID token and its audience before resolving the
provider/subject link. For a new link, it requires a verified email and a Gmail
address or Google Workspace hosted-domain claim. Linking an existing local user
also requires that local email to be confirmed. Other email domains and
unconfirmed local accounts are not silently linked. A Google-created account
may have a null local password; this is Google OIDC sign-in, not a general OAuth
provider-integration platform.
