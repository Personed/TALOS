# 0274. Equipe as the web app's front, with Início kept as a board alias

- Status: Proposed
- Date: 2026-12-12
- Amends: 0108 (Início as the start page), 0135 (My Home as a page of its own)
- Code: `apps/web/src/routes/index.tsx`, `apps/web/src/routes/org.$orgId.home.tsx`, `apps/web/src/routes/org.$orgId.index.tsx`, `apps/web/src/routes/org.$orgId.conversations.tsx`, `apps/web/src/pages/TeamPage.tsx`, `apps/web/src/pages/HomePage.tsx`, `apps/web/src/components/AccountSettings.tsx`, `apps/web/src/pages/DashboardPage.tsx`, `apps/web/src/pages/DashboardsPage.tsx`, `packages/client/src/lib/places.ts`, `packages/client/src/lib/notifications.ts`

## Context

The hosted web app opened on Início, while the navigation's Home destination and the work people most often needed were the team and its conversations. In production this cost an extra redirect and loaded Início's broad composition before the person reached Equipe. The request for the hosted product was direct: remove `/home` as a destination, make Equipe the front, and send `/` and `/home` to Equipe with replacement rather than leaving the old address in history.

Início also carried two different things: the person's home board/widgets (ADR 0135) and, on phone-width navigation, the conversations roster. Removing its route without a home for either would have broken pinned widgets, notifications that open home widgets, and the mobile Conversas place.

## Decision

1. **Equipe is the only front.** Every navigation item named Home/Início goes to `/org/{orgId}/team`. `/org/{orgId}/home` remains only as a compatibility redirect and replaces itself with Equipe. The app's `/` entry goes directly to Equipe with replacement, and a bare `/org/{orgId}` does the same; neither reads the old per-person start preference. The web no longer offers that preference, because a control that cannot change the app's entry would be misleading. Its server value remains harmless for old clients and other surfaces.
2. **The home-board experience is not deleted.** `Meu Início` is listed under Painéis at the stable alias `/org/{orgId}/dashboards/home`, which renders the existing HomePage or LabHome experience according to the workspace shape. Notifications and pin actions that target the person's home board use that alias. The actual dashboard id continues to identify the board in data and mutations.
3. **Conversas gets its own web route.** `/org/{orgId}/conversations` renders the roster that phone-width navigation previously reached through `/home`; the Conversas place owns it and the legacy home path for active-place matching.
4. **"Use on Home" is removed from board actions.** With no `/home` destination there is no longer a separate home page for another board to replace. The server setting remains harmless for old clients, but new web clients neither set nor display it.
5. **The team's agenda moves with the team's front.** Equipe's default "now" view includes the team agenda that Início surfaced. The heavier non-default Equipe views (list, chart, map, sectors and usage) are lazy-loaded, and the agenda itself waits for the first quiet moment after the live team picture, so opening Equipe does not pay for every visualization before one is chosen.
6. **No storage or server contract changes.** SQLite already opens file databases in WAL mode with `synchronous=NORMAL` and a busy timeout; a regression test now covers those pragmas. Static assets were already served with long immutable caching and precompressed variants, so no server change was needed for either.

## Consequences

- Old `/home` links do not break, but they never render the old page; they land on Equipe.
- `/dashboards/home` is now a semantic alias in the web app, not a dashboard id stored by the server.
- The web app no longer applies or exposes a per-person start choice: Equipe is mandatory at its entry. Existing server-side values are ignored there rather than migrated or deleted; the browser's old last-place memory is likewise ignored and is no longer rewritten on every navigation.
- Início's widgets remain available, but one level deeper under Painéis rather than as the product's front.
- In Vertra builds, route-level code splitting remains deliberately consolidated to avoid the edge's small-request burst limit (ADR 9010). React-level lazy imports still keep the heaviest team visualizations out of the first render path.

## Alternatives considered

- **Deleting the home experience outright.** Rejected: home boards, widgets and notification deep links are existing data and product behavior, and removing `/home` was a routing change, not a data deletion.
- **Preserving explicit start choices over Equipe.** Rejected: the hosted product's requirement was a direct `/` → Equipe entry. Keeping a preference that the entry ignored would have left a dead setting in the interface.
- **Keeping the conversation roster only inside channels.** Rejected on phone-width navigation: the Conversas place would have lost its landing page.
