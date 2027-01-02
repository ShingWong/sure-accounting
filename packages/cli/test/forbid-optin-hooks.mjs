// SPDX-License-Identifier: MIT
// ESM resolve hook that fails if an opt-in module is loaded during default
// Core GL boot. Used only by the lazy-import discipline test.

const FORBIDDEN = [
  /^pg$/,
  /^@tursodatabase\/database(\/.*)?$/,
  /^@shing\.wong\/sure-state(\/.*)?$/,
  /^@shing\.wong\/sure-worm(\/.*)?$/,
  /^@shing\.wong\/sure-mail(\/.*)?$/,
  /^@shing\.wong\/sure-mail-model(\/.*)?$/,
  /^@shing\.wong\/sure-gentic(\/.*)?$/,
  /^@shing\.wong\/sure-document(\/.*)?$/,
  /^@shing\.wong\/sure-factor(\/.*)?$/,
  /^@shing\.wong\/sure-ui(\/.*)?$/,
  /^@shing\.wong\/sure-accounting-host-node\/gnucash$/,
  /^@shing\.wong\/sure-accounting-host-node\/quickbooks$/,
  /^@shing\.wong\/sure-accounting-host-node\/(subledgers|ai-workflows|bank-import)$/,
  /^@shing\.wong\/sure-accounting-reports(\/.*)?$/,
];

export async function resolve(specifier, context, nextResolve) {
  if (FORBIDDEN.some((pattern) => pattern.test(specifier))) {
    throw new Error(`E_LAZY_IMPORT_FORBIDDEN: default boot loaded opt-in module "${specifier}"`);
  }
  return nextResolve(specifier, context);
}
