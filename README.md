# Awesome-OS Capability Redirector (`awesome-os/capability-redirector`)

Zero-dependency native Node.js TypeScript (`.mts`, `erasableSyntaxOnly`) geo-aware OCI-CAS and GitHub Release capability mirror redirector with health and latency-based failover.

## Endpoints

- `GET /health` — Aggregated mirror health summary across regions (`200` when healthy/degraded, `503` when all mirrors are down).
- `GET /mirrors` — Configured regional and global fallback mirrors.
- `GET /cas/blobs/sha256/:digest` — `302 Found` redirect to the healthiest lowest-latency OCI-CAS mirror (`?region=eu|us|ap|global` or `X-Awesome-Region`).
- `GET /cap/:repo/:tag/:asset` — `302 Found` redirect to the best mirror's capability release asset (global fallback: `https://github.com/awesome-os/<repo>/releases/download/<tag>/<asset>`).

## Commands

```bash
npm run build:prebuilt
npm test
npm start
```

## License

Apache-2.0 — Copyright 2027 AwesomeOs contributors.
