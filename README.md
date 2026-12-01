# Saathi

Bilingual field-service companion with a React worker UI, Express API, InsForge storage and Bolna voice tools.

A worker follows a service assignment from arrival through photo checkpoints, billing and completion. A presenter can review progress. The app shares the same next-step rules between the screen and voice tools.

## Run locally

Node 22.12+ and npm.

```sh
npm ci
npm test
npm run build
```

For an interactive assignment, use your own InsForge project. Apply the migrations in filename order and create a private storage bucket named saathi-evidence. Set INSFORGE_URL and INSFORGE_API_KEY in a local .env file. Generate SESSION_SECRET with at least 32 random characters. Run npm start and open the worker and presenter URLs written locally to artifacts/private/bootstrap.json. Set SAATHI_DEMO_CONTROLS=true for demo controls. Live calls require separate Bolna configuration in [server/config.ts](server/config.ts). The bundled Hindi instructions use device speech synthesis.

## Source layout

[client/](client/) holds the worker and presenter screens. [shared/](shared/) defines the next-step rules. [server/](server/) implements sessions, job transitions, storage and the voice integration. [migrations/](migrations/) contains the PostgreSQL schema and transition guards.

## Verify

```sh
npm run typecheck
npm test
```
