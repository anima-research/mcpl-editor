/**
 * Feature set declarations for the editor MCPL server.
 */

import type { FeatureSetDeclaration } from '@animalabs/mcpl-core';

export const featureSets: Record<string, FeatureSetDeclaration> = {
  'editor.observe': {
    name: 'editor.observe',
    description: 'Receive notifications when the document changes',
    uses: ['pushEvents', 'stateUpdate'],
    rollback: false,
    hostState: false,
  },
  'editor.read': {
    name: 'editor.read',
    description: 'Read document content and structure',
    uses: ['tools'],
    rollback: false,
    hostState: false,
  },
  'editor.write': {
    name: 'editor.write',
    description: 'Edit the document',
    uses: ['tools'],
    rollback: true,
    hostState: false,
  },
  'editor.chat': {
    name: 'editor.chat',
    description: 'Chat with the human editing the document',
    uses: ['channels.publish', 'channels.observe'],
    rollback: false,
    hostState: false,
  },
  'editor.branches': {
    name: 'editor.branches',
    description: 'Manage host branches from the editor UI',
    uses: ['branches'],
    rollback: false,
    hostState: false,
  },
};

/** Check if a feature set name matches a concrete name or wildcard pattern (e.g. `*`, `editor.*`). */
export function matchesFeatureSetPattern(name: string, pattern: string): boolean {
  if (!name || !pattern) return false;
  if (pattern === '*' || pattern === name) return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1); // includes trailing '.'
    return name.startsWith(prefix) && name.length > prefix.length;
  }
  return false;
}

/** Check if a feature set is enabled (supports wildcards like `*` and `editor.*`). */
export function isEnabled(name: string, enabled: Set<string>): boolean {
  if (!name) return false;
  if (enabled.has(name) || enabled.has('*')) return true;
  // Wildcard: editor.* matches editor.read, editor.write, etc.
  const parts = name.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join('.') + '.*';
    if (enabled.has(prefix)) return true;
  }
  return false;
}

/**
 * Apply a `featureSets/update` delta (`enabled` / `disabled`) to an enabled set,
 * expanding wildcard patterns (like `editor.*` or `*`) against `knownFeatureSets`
 * so disabling a single feature set after a wildcard enable — or disabling via
 * wildcard after individual enables — behaves consistently.
 */
export function updateEnabledFeatureSets(
  enabled: Set<string>,
  update: { enabled?: string[]; disabled?: string[] },
  knownFeatureSets: Iterable<string> = Object.keys(featureSets),
): void {
  const known = Array.from(knownFeatureSets);

  if (update.enabled) {
    for (const pattern of update.enabled) {
      if (pattern === '*' || pattern.endsWith('.*')) {
        let matchedAny = false;
        for (const name of known) {
          if (matchesFeatureSetPattern(name, pattern)) {
            enabled.add(name);
            matchedAny = true;
          }
        }
        if (!matchedAny) enabled.add(pattern);
      } else {
        enabled.add(pattern);
      }
    }
  }

  if (update.disabled) {
    for (const pattern of update.disabled) {
      // Expand any existing wildcard entries in `enabled` before deleting so
      // disabling a single feature set after a wildcard stays effective.
      for (const existing of Array.from(enabled)) {
        if (existing === '*' || existing.endsWith('.*')) {
          enabled.delete(existing);
          for (const name of known) {
            if (matchesFeatureSetPattern(name, existing)) {
              enabled.add(name);
            }
          }
        }
      }

      if (pattern === '*' || pattern.endsWith('.*')) {
        for (const existing of Array.from(enabled)) {
          if (matchesFeatureSetPattern(existing, pattern)) {
            enabled.delete(existing);
          }
        }
      }
      enabled.delete(pattern);
    }
  }
}

/** Get the feature set name for a tool. */
export function featureSetForTool(toolName: string): string {
  switch (toolName) {
    case 'get_document':
    case 'get_outline':
      return 'editor.read';
    case 'edit_document':
      return 'editor.write';
    default:
      return 'editor.read';
  }
}
