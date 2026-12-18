import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CapabilityRedirector } from '../src/index.mts';
import { CapabilityRedirectorServer } from '../src/server.mts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_DIGEST = 'a'.repeat(64);

test('selectMirror picks lowest-priority/latency healthy mirror per region and global fallback', () => {
  const redirector = new CapabilityRedirector();

  const eu = redirector.selectMirror({ region: 'eu' });
  assert.equal(eu.id, 'eu-fra-01');
  assert.equal(eu.region, 'eu');

  const us = redirector.selectMirror({ region: 'us' });
  assert.equal(us.id, 'us-iad-01');

  const ap = redirector.selectMirror({ region: 'ap' });
  assert.equal(ap.id, 'ap-tok-01');

  const unknown = redirector.selectMirror({ region: 'sa' });
  assert.equal(unknown.id, 'global-github-01');
  assert.equal(unknown.region, 'global');
});

test('selectMirror fails over when regional mirrors become unhealthy', () => {
  const redirector = new CapabilityRedirector();

  // Primary EU mirror down -> fails over to secondary EU mirror
  redirector.setMirrorHealth('eu-fra-01', false);
  const euSecondary = redirector.selectMirror({ region: 'eu' });
  assert.equal(euSecondary.id, 'eu-ams-02');

  // All EU mirrors down -> fails over to global GitHub fallback
  redirector.setMirrorHealth('eu-ams-02', false);
  const fallback = redirector.selectMirror({ region: 'eu' });
  assert.equal(fallback.id, 'global-github-01');
  assert.equal(fallback.region, 'global');

  // requireHealthy: false still allows selecting the primary EU mirror
  const forced = redirector.selectMirror({ region: 'eu', requireHealthy: false });
  assert.equal(forced.id, 'eu-fra-01');

  const summary = redirector.getHealthSummary();
  assert.equal(summary.status, 'degraded');
  assert.equal(summary.unhealthyMirrors, 2);
  assert.equal(summary.regions.eu.healthy, 0);

  // All mirrors unhealthy -> throws when requireHealthy is true
  for (const m of redirector.getMirrors()) {
    redirector.setMirrorHealth(m.id, false);
  }
  assert.equal(redirector.getHealthSummary().status, 'down');
  assert.throws(() => redirector.selectMirror({ region: 'eu' }), /No healthy mirrors/);
});

test('resolveBlobUrl and resolveCapabilityUrl format URLs and validate inputs', () => {
  const redirector = new CapabilityRedirector();

  const blob = redirector.resolveBlobUrl(`sha256:${SAMPLE_DIGEST}`, { region: 'us' });
  assert.equal(blob.url, `https://us-cas.awesome-os.org/v2/cas/blobs/sha256/${SAMPLE_DIGEST}`);
  assert.equal(blob.digest, `sha256:${SAMPLE_DIGEST}`);

  const cap = redirector.resolveCapabilityUrl(
    'ttfx-bootloader',
    'v0.0.0-t12345678.abcdef01.87654321.0',
    'BOOTX64.EFI',
    { region: 'global' },
  );
  assert.equal(
    cap.url,
    'https://github.com/awesome-os/ttfx-bootloader/releases/download/v0.0.0-t12345678.abcdef01.87654321.0/BOOTX64.EFI',
  );

  assert.throws(() => redirector.resolveBlobUrl('not-a-digest'), /Invalid sha256 digest/);
  assert.throws(
    () => redirector.resolveCapabilityUrl('../evil', 'v1', 'asset.bin'),
    /Invalid repo/,
  );
});

test('CapabilityRedirectorServer serves /health, /mirrors, and 302 redirects for CAS blobs & capability assets', async () => {
  const redirector = new CapabilityRedirector();
  const server = new CapabilityRedirectorServer(redirector, { host: '127.0.0.1', port: 0 });
  const addr = await server.start();

  try {
    // GET /health
    const healthRes = await fetch(`${addr.url}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      status: string;
      totalMirrors: number;
      healthyMirrors: number;
    };
    assert.equal(health.status, 'ok');
    assert.equal(health.totalMirrors, 5);
    assert.equal(health.healthyMirrors, 5);

    // GET /mirrors
    const mirrorsRes = await fetch(`${addr.url}/mirrors`);
    assert.equal(mirrorsRes.status, 200);
    const mirrorsBody = (await mirrorsRes.json()) as {
      defaultRegion: string;
      mirrors: Array<{ id: string }>;
    };
    assert.equal(mirrorsBody.defaultRegion, 'global');
    assert.equal(mirrorsBody.mirrors.length, 5);

    // GET /cas/blobs/sha256/:digest -> 302 redirect to EU mirror
    const blobRes = await fetch(`${addr.url}/cas/blobs/sha256/${SAMPLE_DIGEST}?region=eu`, {
      redirect: 'manual',
    });
    assert.equal(blobRes.status, 302);
    assert.equal(
      blobRes.headers.get('location'),
      `https://eu-cas.awesome-os.org/v2/cas/blobs/sha256/${SAMPLE_DIGEST}`,
    );
    assert.equal(blobRes.headers.get('x-awesome-mirror'), 'eu-fra-01');

    // GET /cap/:repo/:tag/:asset -> 302 redirect to global GitHub fallback
    const capRes = await fetch(
      `${addr.url}/cap/kernel-linux/v1.0.0/vmlinuz-awesome?region=global`,
      { redirect: 'manual' },
    );
    assert.equal(capRes.status, 302);
    assert.equal(
      capRes.headers.get('location'),
      'https://github.com/awesome-os/kernel-linux/releases/download/v1.0.0/vmlinuz-awesome',
    );
    assert.equal(capRes.headers.get('x-awesome-mirror'), 'global-github-01');

    // Failover over HTTP when EU mirrors go unhealthy
    redirector.setMirrorHealth('eu-fra-01', false);
    redirector.setMirrorHealth('eu-ams-02', false);
    const failoverRes = await fetch(`${addr.url}/cas/blobs/sha256/${SAMPLE_DIGEST}?region=eu`, {
      redirect: 'manual',
    });
    assert.equal(failoverRes.status, 302);
    assert.equal(failoverRes.headers.get('x-awesome-mirror'), 'global-github-01');

    // Invalid digest returns 400; unknown route returns 404
    const badDigest = await fetch(`${addr.url}/cas/blobs/sha256/bad`, { redirect: 'manual' });
    assert.equal(badDigest.status, 400);

    const notFound = await fetch(`${addr.url}/unknown`);
    assert.equal(notFound.status, 404);
  } finally {
    await server.stop();
  }
});

test('prebuilt/manifest contains valid SemVer-Triplet metadata', () => {
  const prebuilt = readFileSync(join(root, 'prebuilt', 'manifest'), 'utf8');
  assert.match(prebuilt, /^abi=[a-f0-9]{8}$/m);
  assert.match(prebuilt, /^signature=[a-f0-9]{8}$/m);
  assert.match(prebuilt, /^impl=[a-f0-9]{8}$/m);
  assert.match(prebuilt, /^version=0\.0\.0-t[a-f0-9]{8}\.[a-f0-9]{8}\.[a-f0-9]{8}\.\d+$/m);
});
