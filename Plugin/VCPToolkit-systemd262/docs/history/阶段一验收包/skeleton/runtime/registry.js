'use strict';

function createRegistry(entries = {}) {
  const registry = new Map();
  for (const name of ['ShellRun', 'ShellAwait', 'ShellKill', 'ReadFile', 'WriteFile', 'EditFile', 'Search']) {
    const entry = entries[name];
    if (entry) registry.set(name, entry);
  }
  return registry;
}

module.exports = { createRegistry };
