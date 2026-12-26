/**
 * The monitoring drift test.
 *
 * A monitoring config is worse than none when it looks right and watches
 * nothing: a scrape target for a container that no longer exists, or an alert
 * on a metric no service publishes, both read as silence — which from the
 * outside is indistinguishable from health. So every target is checked against
 * the stack that was generated, and every metric named in a rule is checked
 * against the source of the service that is supposed to export it.
 *
 * Offline and dependency-free by construction, like the rest of `deploy`: it
 * renders the plan and reads source files, and picks the rendered YAML apart
 * with line matching rather than pulling in a parser. What that cannot prove
 * is that Prometheus itself accepts the file, so the indentation the format
 * depends on is asserted explicitly below.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDER,
  planStack,
  renderAlertmanager,
  renderAlerts,
  renderBlackbox,
  renderCompose,
  renderPrometheus,
} from '../provision.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

const options = (extra = {}) => ({
  customer: 'demo',
  org: 'demo',
  domain: 'demo.example.com',
  moduleIds: ['mod-04-invoice-billing', 'mod-13-offers'],
  allServices: false,
  ...extra,
});

const plan = planStack(options());
const prometheus = renderPrometheus(plan);
const alerts = renderAlerts(plan);
const compose = renderCompose(plan, '..');

/** The quoted targets of one scrape job, in order. */
function targetsOf(config: string, job: string): string[] {
  const section = config.slice(config.indexOf(`job_name: ${job}`));
  const next = section.indexOf('job_name:', 1);
  const body = next === -1 ? section : section.slice(0, next);
  return [...body.matchAll(/^\s+- '([^']+)'$/gm)].map((m) => m[1]!);
}

/** Every `- alert: X` in a rules file. */
const alertNames = (config: string): string[] =>
  [...config.matchAll(/^\s+- alert: (\S+)$/gm)].map((m) => m[1]!);

/** The `expr:` of each rule, in the same order. */
const alertExprs = (config: string): string[] =>
  [...config.matchAll(/^\s+expr: (.+)$/gm)].map((m) => m[1]!);

describe('scrape targets match the stack', () => {
  it('scrapes every service in the selection, and nothing else', () => {
    const expected = plan.services.map((s) => `${s.name}:${s.service.defaultPort}`).sort();
    expect(targetsOf(prometheus, 'platform-services').sort()).toEqual(expected);
  });

  it('probes readiness for every service AND module — the modules publish no metrics', () => {
    const expected = [
      ...plan.services.map((s) => `http://${s.name}:${s.service.defaultPort}/api/ready`),
      ...plan.modules.map((m: { subdomain: string; mod: { defaultPort: number } }) =>
        `http://${m.subdomain}:${m.mod.defaultPort}/api/ready`),
    ].sort();
    expect(targetsOf(prometheus, 'readiness').sort()).toEqual(expected);
  });

  it('names only containers the compose file defines', () => {
    for (const target of [...targetsOf(prometheus, 'platform-services'), ...targetsOf(prometheus, 'readiness')]) {
      const host = target.replace(/^http:\/\//, '').split(':')[0]!;
      expect(compose, `${host} is scraped but is not a container in this stack`).toContain(`  ${host}:`);
    }
  });

  it('grows with the selection', () => {
    const bigger = planStack(options({ allServices: true }));
    const targets = targetsOf(renderPrometheus(bigger), 'platform-services');
    expect(targets).toHaveLength(bigger.services.length);
    expect(targets.length).toBeGreaterThan(plan.services.length);
  });
});

/** Not ours: what blackbox-exporter and node-exporter publish, and what backup.mjs hands the latter. */
const FROM_EXPORTERS = new Set([
  'up', 'probe_success', 'probe_ssl_earliest_cert_expiry', 'node_filesystem_avail_bytes', 'node_filesystem_size_bytes', 'stack_backup_last_success_timestamp_seconds',
]);

describe('alert rules mean something', () => {
  it('always covers a container being down, not ready, or erroring', () => {
    expect(alertNames(alerts)).toEqual(expect.arrayContaining(['ContainerDown', 'NotReady', 'ServerErrors']));
  });

  it('every domain metric it alerts on is really exported by a selected service', () => {
    // The gauge names live in each service's app.ts. Rename one there and the
    // rule quietly stops matching anything — the failure this test exists for.
    const sources = plan.services.map(({ service }) => ({
      id: service.id,
      src: readFileSync(`${root}/platform/${service.id}/server/app.ts`, 'utf8'),
    }));
    const domainMetrics = alertExprs(alerts)
      .flatMap((expr) => expr.match(/[a-z][a-z0-9_]*_[a-z0-9_]+/g) ?? [])
      .filter((m) => !m.startsWith('http_requests') && !FROM_EXPORTERS.has(m));

    expect(domainMetrics.length, 'no domain metric is watched at all').toBeGreaterThan(0);
    for (const metric of new Set(domainMetrics)) {
      const exporter = sources.find(({ src }) => src.includes(`name: '${metric}'`));
      expect(exporter, `no service in this stack exports ${metric}`).toBeDefined();
    }
  });

  /**
   * The converse check, and the one that was missing.
   *
   * The test above proves every metric we alert on is really exported. It says
   * nothing about a service that exports gauges nobody alerts on — which is
   * how PS-12 shipped: `banking_orders_failed` (each one a payment whose
   * outcome is UNKNOWN) and `banking_chain_valid` were served, scraped by the
   * generated Prometheus, and watched by nothing. Metrics arriving where no
   * rule reads them is indistinguishable from health.
   */
  it('alerts on every service that publishes domain gauges of its own', () => {
    // Not every gauge is a health signal. These are inventory counts — how
    // many parties exist, how many files are under retention — and paging on
    // them would be noise. Listed rather than pattern-matched so that adding a
    // gauge nobody watches is a visible decision with a name on it, not an
    // omission.
    const INFORMATIONAL = new Set(['customers_parties_total', 'customers_suppliers_total', 'files_objects_retained']);

    // PS-14 is opt-in (--local-model): --all-services alone leaves it out.
    const everything = planStack(options({ allServices: true, localModel: 'qwen3.5-4b' }));
    expect(everything.services.map((s: any) => s.service.id)).toContain('ps-14-local-models');
    const watched = new Set(
      alertExprs(renderAlerts(everything)).flatMap((expr) => expr.match(/[a-z][a-z0-9_]*_[a-z0-9_]+/g) ?? []),
    );

    const unwatched: string[] = [];
    for (const { service } of everything.services) {
      const src = readFileSync(`${root}/platform/${service.id}/server/app.ts`, 'utf8');
      // A domain gauge is any name declared in this service's own gauge list.
      // `http_requests_total` comes from the shared telemetry module, not from
      // the service, so it does not count as something this service publishes.
      const gauges = [...src.matchAll(/name: '([a-z][a-z0-9_]*_[a-z0-9_]+)'/g)]
        .map((m) => m[1]!)
        .filter((n) => !n.startsWith('http_requests') && !INFORMATIONAL.has(n));
      if (gauges.length > 0 && !gauges.some((g) => watched.has(g))) {
        unwatched.push(`${service.id} publishes ${gauges.join(', ')} and nothing alerts on any of them`);
      }
    }
    expect(unwatched).toEqual([]);
  });

  it('leaves out rules for services this stack does not run', () => {
    // PS-02 is not in this selection, nor PS-05 in one without a mailbox to read, so
    // their rules must be absent: a rule nobody can ever satisfy reads as permanent good news.
    expect(plan.services.map((s) => s.service.id)).not.toContain('ps-02-workflow-engine');
    expect(alertNames(alerts)).not.toContain('WebhookDeliveriesNotDraining');
    expect(alertNames(renderAlerts(planStack(options({ moduleIds: ['mod-13-offers'] }))))).not.toContain('IntegrationSyncFailing');
    // …and the ones it does run are there.
    expect(alertNames(alerts)).toContain('AuditChainBroken');

    const everything = renderAlerts(planStack(options({ allServices: true })));
    expect(alertNames(everything)).toContain('WebhookDeliveriesNotDraining');
    expect(alertNames(everything)).toContain('IntegrationSyncFailing');
  });

  it('gives every rule a severity and a delay, so a blip is not a page', () => {
    const severities = [...alerts.matchAll(/^\s+labels: \{ severity: (\w+) \}$/gm)].map((m) => m[1]!);
    const delays = [...alerts.matchAll(/^\s+for: (\S+)$/gm)].map((m) => m[1]!);
    expect(severities).toHaveLength(alertNames(alerts).length);
    expect(delays).toHaveLength(alertNames(alerts).length);
    for (const severity of severities) expect(['critical', 'warning']).toContain(severity);
    for (const delay of delays) expect(delay).toMatch(/^\d+m$/);
  });

  it('keeps the indentation the rules format depends on', () => {
    // Without a YAML parser here, this is what stands between a template edit
    // and a rules file Prometheus refuses to load.
    expect(alerts).toContain('groups:\n  - name: platform\n    rules:\n');
    for (const line of alerts.split('\n')) {
      if (line.startsWith('#') || line.trim() === '') continue;
      expect(line, `unexpected indentation: ${line}`).not.toMatch(/\t/);
      if (line.includes('- alert:')) expect(line.startsWith('      - alert:'), line).toBe(true);
    }
  });
});

describe('what stops a stack without any service being at fault', () => {
  it('asks for every public name through Caddy, so each certificate is seen', () => {
    expect(targetsOf(prometheus, 'certificates')).toEqual([
      ...plan.modules.map((m: { url: string }) => `${m.url}/api/ready`),
      `https://demo.example.com${plan.services[0]!.service.routePrefix}/api/ready`,
    ]);
    // Caddy is asked by its container name; the public one goes along as the name to serve.
    expect(prometheus).toContain("replacement: 'https://caddy$1'");
    expect(prometheus).toContain('target_label: __param_hostname');
    // Reported even once it has ended — that is the moment it matters.
    expect(renderBlackbox(plan)).toMatch(/https_name:[\s\S]*insecure_skip_verify: true/);
  });

  it('warns as early as whoever renews the certificate needs', () => {
    const seconds = (...extra: string[]) => {
      const p = planStack(options({ network: 'internal', tls: extra[0] }));
      return Number(/probe_ssl_earliest_cert_expiry\S* - time\(\) < (\d+)/.exec(renderAlerts(p))![1]);
    };
    expect(seconds('files')).toBe(21 * 86_400);
    // Caddy's own certificates live twelve hours: days would alert for ever.
    expect(seconds('internal')).toBe(3_600);
  });

  it('watches the disk and the age of the backup', () => {
    expect(alertNames(alerts)).toEqual(expect.arrayContaining(['DiskFillingUp', 'DiskAlmostFull', 'BackupOverdue', 'BackupNeverRan']));
    expect(targetsOf(prometheus, 'host')).toEqual(['node-exporter:9100']);
    expect(compose).toContain('./monitoring/textfile:/textfile:ro');
    const written = readFileSync(`${root}/deploy/backup.mjs`, 'utf8');
    expect(written).toContain('stack_backup_last_success_timestamp_seconds ${');
  });
});

describe('the monitoring containers', () => {
  it('are opt-in through a compose profile', () => {
    for (const name of ['prometheus', 'alertmanager', 'blackbox', 'node-exporter']) {
      expect(compose).toContain(`  ${name}:`);
    }
    expect(compose.match(/profiles:\n\s+- "monitoring"/g) ?? []).toHaveLength(4);
  });

  it('persists Prometheus data, so history survives a restart', () => {
    expect(compose).toContain('prometheus-data:/prometheus');
    expect(compose).toContain('  prometheus-data:');
  });

  it('does not route alerts ONLY through the stack it is watching', () => {
    // PS-03 could send the mail, and would be unable to exactly when it counts.
    // So the operator's receiver stays the primary route and the one the
    // operator must fill in; PS-03 (the administrators' phones) may only be an
    // ADDITIONAL route that lets the alert carry on to the operator.
    const config = renderAlertmanager(plan);
    expect(config).toMatch(/route:\n  receiver: operator\n/);
    expect(config).toContain(PLACEHOLDER); // the receiver is the operator's to fill in
    const operator = config.slice(config.indexOf('  - name: operator'));
    expect(operator).not.toMatch(/ps0\d|:40\d\d/);
    if (config.includes('name: phones')) {
      expect(config).toMatch(/- receiver: phones\n      continue: true/);
      // The token is read from a file, never written into this shared file.
      expect(config).toContain('credentials_file:');
      expect(config).not.toMatch(/credentials: /);
    }
  });

  it('probes with a config the blackbox exporter understands', () => {
    expect(renderBlackbox(plan)).toContain('prober: http');
    expect(renderBlackbox(plan)).toContain('valid_status_codes: [200]');
  });
});
