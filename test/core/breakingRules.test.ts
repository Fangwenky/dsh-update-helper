import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { describe, expect, it } from 'vitest';
import {
  sanitizeHttpsUrl,
  validateSafeIdentifier,
  validateSemverVersion,
} from '../../src/core/security.js';
import type { BreakingRuleset } from '../../src/core/types.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rulesPath = path.resolve(testDir, '..', '..', 'data', 'breaking-rules.json');

function loadRuleset(): BreakingRuleset {
  return JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as BreakingRuleset;
}

describe('data/breaking-rules.json', () => {
  it('conforms to BreakingRuleset schema with valid semver, regexes, and https links', () => {
    const ruleset = loadRuleset();

    expect(ruleset.schemaVersion).toBe(1);
    expect(validateSemverVersion(ruleset.version)).toBe(ruleset.version);
    expect(validateSemverVersion(ruleset.minDshVersion)).toBe(ruleset.minDshVersion);
    expect(validateSemverVersion(ruleset.maxDshVersion)).toBe(ruleset.maxDshVersion);
    expect(ruleset.maxDshVersion).toBe('0.4.0-rc.2');
    expect(sanitizeHttpsUrl(ruleset.sourceRepo)).toBe(ruleset.sourceRepo);
    expect(ruleset.rules.length).toBeGreaterThanOrEqual(10);

    const seenIds = new Set<string>();
    for (const rule of ruleset.rules) {
      expect(validateSafeIdentifier(rule.id, 'ruleId')).toBe(rule.id);
      expect(seenIds.has(rule.id)).toBe(false);
      seenIds.add(rule.id);

      expect(rule.titleZh?.trim().length).toBeGreaterThan(0);
      expect(rule.remediationZh?.trim().length).toBeGreaterThan(0);
      expect(validateSemverVersion(rule.introducedInDsh)).toBe(rule.introducedInDsh);
      expect(semver.validRange(rule.affectedRange)).not.toBeNull();
      expect(sanitizeHttpsUrl(rule.upgradeGuideUrl)).toBe(rule.upgradeGuideUrl);
      expect(rule.fileGlobs.length).toBeGreaterThan(0);
      expect(rule.patterns.length).toBeGreaterThan(0);

      for (const pattern of rule.patterns) {
        expect(() => new RegExp(pattern.regex, pattern.flags)).not.toThrow();
        expect(pattern.symbolOrPattern.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('covers and matches all 10 required baseline breaking changes', () => {
    const ruleset = loadRuleset();
    const byId = new Map(ruleset.rules.map((rule) => [rule.id, rule]));

    const requiredSamples: ReadonlyArray<{ readonly id: string; readonly sample: string }> = [
      {
        id: 'cordis-ctx-on-boolean-third-arg',
        sample: "ctx.on('ready', handleReady, true);",
      },
      {
        id: 'dsh-agent-carrier-removed',
        sample: "import { agentCarrier } from '@deepseek-ai/dsh-agent';",
      },
      {
        id: 'dsh-client-ui-rewind-removed',
        sample: "import '@deepseek-ai/dsh-client-ui-rewind';",
      },
      {
        id: 'agent-request-error-event-renamed',
        sample: "ctx.on('agent/request-error', onErr);",
      },
      {
        id: 'bundle-info-updatable-changed',
        sample: 'if (bundle.updatable) { triggerUpdate(); }',
      },
      {
        id: 'associated-service-dot-to-colon-separator',
        sample: "ctx.inject(['remote.pluginManager'], () => {});",
      },
      {
        id: 'core-package-shadowing-risk',
        sample: '{ "dependencies": { "@deepseek-ai/dsh-storage-domain": "^0.3.0" } }',
      },
      {
        id: 'native-node-addon-detected',
        sample: 'const native = require("./build/Release/binding.node");',
      },
      {
        id: 'removed-profile-config-keys',
        sample: 'workflow:\n  enabled: true\n',
      },
      {
        id: 'client-theme-inject-style-removed',
        sample: 'ctx.theme.injectStyle(".foo { color: red; }");',
      },
    ];

    for (const { id, sample } of requiredSamples) {
      const rule = byId.get(id);
      expect(rule, `Missing required breaking rule: ${id}`).toBeDefined();
      const matched = rule?.patterns.some((pattern) =>
        new RegExp(pattern.regex, pattern.flags).test(sample),
      );
      expect(matched, `Rule ${id} failed to match sample: ${sample}`).toBe(true);
    }
  });

  it('scopes core-package-shadowing-risk to non-peer manifestSections', () => {
    const ruleset = loadRuleset();
    const rule = ruleset.rules.find((item) => item.id === 'core-package-shadowing-risk');
    expect(rule).toBeDefined();
    expect(rule?.manifestSections).toEqual([
      'dependencies',
      'optionalDependencies',
      'bundledDependencies',
    ]);
    expect(rule?.manifestSections).not.toContain('peerDependencies');
  });
});
