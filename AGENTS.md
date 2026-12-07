# Repository Guidelines (AGENTS.md)

## Git & Pull Request Workflow

- `main` is protected and requires changes via Pull Request; develop on a feature/fix branch off `main`.
- **Always use Rebase and merge** when merging Pull Requests (`gh pr merge <num> --rebase`, or **Rebase and merge** in the GitHub UI) to keep `main` history linear. Do not use merge commits or squash merges unless explicitly requested by the user.
- GitHub's **Automatically delete head branches** (`delete_branch_on_merge`) is enabled. After merging a PR, pull `main` locally and delete the merged local branch (`git branch -d <branch>`).

## Repository Layout & Local Verification

- `android/` — Android client (Kotlin, Jetpack Compose, Material 3, Room, FCM).
  - Verify: `cd android && ./gradlew assembleDebug`
- `server/` — Self-hosted Go push server (Gin + SQLite + FCM HTTP v1).
  - Verify: `cd server && go test ./... && go build .`
- `worker/` — Cloudflare Workers + D1 serverless push server (`wrangler.jsonc`, zero runtime dependencies).
  - Verify: `cd worker && npm run typecheck && npm test && npx wrangler deploy --dry-run`
  - After changing bindings in `worker/wrangler.jsonc`, regenerate types via `cd worker && npm run types`.

## Security & Secrets Hygiene

- Never commit Firebase credentials (`server/firebase-service-account.json`, private `google-services.json`), Android release keystores, `.env*`, `worker/.dev.vars*`, or personal deployment overrides (`worker/wrangler.local.jsonc`).
- Keep `worker/wrangler.jsonc` free of personal domains, account IDs, and real D1 `database_id` values so the repository stays clean for one-click open-source deployment.
- Keep notification channel IDs (`zhi_channel_default_v4`, `zhi_channel_urgent_v4`, `zhi_group_<group>`) synchronized across `android/`, `server/`, and `worker/`.
