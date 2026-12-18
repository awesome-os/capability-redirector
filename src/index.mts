/**
 * @file src/index.mts
 * @description Geo-aware OCI-CAS and GitHub Release capability mirror redirector
 * with health and latency-based failover.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type MirrorRegion = 'eu' | 'us' | 'ap' | 'global';

export interface MirrorEntry {
  id: string;
  name: string;
  region: MirrorRegion | string;
  casBaseUrl: string;
  releasesBaseUrl: string;
  priority: number;
  healthy: boolean;
  latencyMs: number;
  fallback?: boolean;
  capabilities?: string[];
  lastCheckedAt?: string;
}

export interface MirrorsConfig {
  schemaVersion: number;
  defaultRegion: MirrorRegion | string;
  mirrors: MirrorEntry[];
}

export interface SelectMirrorOptions {
  region?: string;
  requireHealthy?: boolean;
}

export interface ResolvedUrl {
  url: string;
  mirror: MirrorEntry;
  region: string;
  digest?: string;
}

export interface RegionHealthSummary {
  total: number;
  healthy: number;
  bestLatencyMs: number | null;
}

export interface HealthSummary {
  status: 'ok' | 'degraded' | 'down';
  totalMirrors: number;
  healthyMirrors: number;
  unhealthyMirrors: number;
  defaultRegion: string;
  regions: Record<string, RegionHealthSummary>;
  mirrors: Array<{
    id: string;
    region: string;
    healthy: boolean;
    latencyMs: number;
    priority: number;
    fallback: boolean;
  }>;
}

const DEFAULT_MIRRORS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'mirrors.json');
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._+-]+$/;

export function loadMirrorsConfig(filePath: string = DEFAULT_MIRRORS_PATH): MirrorsConfig {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as MirrorsConfig;
  if (!parsed || !Array.isArray(parsed.mirrors)) {
    throw new Error(`Invalid mirrors configuration at ${filePath}`);
  }
  return parsed;
}

function normalizeDigest(digest: string): string {
  const trimmed = digest.trim().toLowerCase();
  const hex = trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
  if (!SHA256_HEX_RE.test(hex)) {
    throw new Error(`Invalid sha256 digest: ${digest}`);
  }
  return hex;
}

function validateSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return trimmed;
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function compareMirrors(a: MirrorEntry, b: MirrorEntry): number {
  if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.latencyMs - b.latencyMs;
}

export class CapabilityRedirector {
  readonly defaultRegion: string;
  private readonly mirrors: MirrorEntry[];

  constructor(configOrPath?: MirrorsConfig | string) {
    const config =
      typeof configOrPath === 'string'
        ? loadMirrorsConfig(configOrPath)
        : configOrPath ?? loadMirrorsConfig();
    this.defaultRegion = (config.defaultRegion || 'global').toLowerCase();
    this.mirrors = config.mirrors.map((m) => ({
      ...m,
      region: m.region.toLowerCase(),
      fallback: Boolean(m.fallback),
    }));
  }

  getMirrors(): MirrorEntry[] {
    return this.mirrors.map((m) => ({ ...m }));
  }

  setMirrorHealth(id: string, healthy: boolean, latencyMs?: number): MirrorEntry {
    const mirror = this.mirrors.find((m) => m.id === id);
    if (!mirror) {
      throw new Error(`Unknown mirror id: ${id}`);
    }
    mirror.healthy = healthy;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
      mirror.latencyMs = latencyMs;
    }
    mirror.lastCheckedAt = new Date().toISOString();
    return { ...mirror };
  }

  selectMirror(opts: SelectMirrorOptions = {}): MirrorEntry {
    const requireHealthy = opts.requireHealthy ?? true;
    const requestedRegion = opts.region?.trim().toLowerCase() || this.defaultRegion;

    const pool = requireHealthy ? this.mirrors.filter((m) => m.healthy) : [...this.mirrors];
    if (pool.length === 0) {
      throw new Error('No healthy mirrors available');
    }

    // 1. Exact requested region match
    const regional = pool.filter((m) => m.region === requestedRegion);
    if (regional.length > 0) {
      regional.sort(compareMirrors);
      return { ...regional[0] };
    }

    // 2. Global fallback mirrors
    const globalFallback = pool.filter((m) => m.region === 'global' || m.fallback);
    if (globalFallback.length > 0) {
      globalFallback.sort(compareMirrors);
      return { ...globalFallback[0] };
    }

    // 3. Any remaining mirror in pool sorted by health, priority, and latency
    const remaining = [...pool].sort(compareMirrors);
    return { ...remaining[0] };
  }

  resolveBlobUrl(digest: string, opts: SelectMirrorOptions = {}): ResolvedUrl {
    const hex = normalizeDigest(digest);
    const mirror = this.selectMirror(opts);
    const url = `${stripTrailingSlash(mirror.casBaseUrl)}/blobs/sha256/${hex}`;
    return {
      url,
      mirror,
      region: mirror.region,
      digest: `sha256:${hex}`,
    };
  }

  resolveCapabilityUrl(
    repo: string,
    tag: string,
    asset: string,
    opts: SelectMirrorOptions = {},
  ): ResolvedUrl {
    const safeRepo = validateSegment('repo', repo);
    const safeTag = validateSegment('tag', tag);
    const safeAsset = validateSegment('asset', asset);
    const mirror = this.selectMirror(opts);
    const base = stripTrailingSlash(mirror.releasesBaseUrl);
    const url = `${base}/${encodeURIComponent(safeRepo)}/releases/download/${encodeURIComponent(safeTag)}/${encodeURIComponent(safeAsset)}`;
    return {
      url,
      mirror,
      region: mirror.region,
    };
  }

  getHealthSummary(): HealthSummary {
    const totalMirrors = this.mirrors.length;
    const healthyMirrors = this.mirrors.filter((m) => m.healthy).length;
    const unhealthyMirrors = totalMirrors - healthyMirrors;

    let status: 'ok' | 'degraded' | 'down' = 'ok';
    if (healthyMirrors === 0) {
      status = 'down';
    } else if (unhealthyMirrors > 0) {
      status = 'degraded';
    }

    const regions: Record<string, RegionHealthSummary> = {};
    for (const mirror of this.mirrors) {
      let summary = regions[mirror.region];
      if (!summary) {
        summary = { total: 0, healthy: 0, bestLatencyMs: null };
        regions[mirror.region] = summary;
      }
      summary.total += 1;
      if (mirror.healthy) {
        summary.healthy += 1;
        if (summary.bestLatencyMs === null || mirror.latencyMs < summary.bestLatencyMs) {
          summary.bestLatencyMs = mirror.latencyMs;
        }
      }
    }

    return {
      status,
      totalMirrors,
      healthyMirrors,
      unhealthyMirrors,
      defaultRegion: this.defaultRegion,
      regions,
      mirrors: this.mirrors.map((m) => ({
        id: m.id,
        region: m.region,
        healthy: m.healthy,
        latencyMs: m.latencyMs,
        priority: m.priority,
        fallback: Boolean(m.fallback),
      })),
    };
  }
}

export function createRedirectorCapability(configOrPath?: MirrorsConfig | string) {
  const redirector = new CapabilityRedirector(configOrPath);
  return {
    redirector,
    'redirector.resolve': (params: {
      kind: 'blob' | 'capability';
      digest?: string;
      repo?: string;
      tag?: string;
      asset?: string;
      region?: string;
      requireHealthy?: boolean;
    }) => {
      if (params.kind === 'blob') {
        if (!params.digest) throw new Error('digest is required for blob resolution');
        return redirector.resolveBlobUrl(params.digest, {
          region: params.region,
          requireHealthy: params.requireHealthy,
        });
      }
      if (!params.repo || !params.tag || !params.asset) {
        throw new Error('repo, tag, and asset are required for capability resolution');
      }
      return redirector.resolveCapabilityUrl(params.repo, params.tag, params.asset, {
        region: params.region,
        requireHealthy: params.requireHealthy,
      });
    },
    'redirector.health': () => redirector.getHealthSummary(),
  };
}
