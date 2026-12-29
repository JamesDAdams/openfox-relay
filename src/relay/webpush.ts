import * as webpushNamespace from 'web-push'

/**
 * `web-push` is CommonJS and its ESM interop differs between Node and Vitest
 * (a namespace import exposes the functions under `.default` in one runtime and
 * directly in the other). Resolve once so both runtimes see the real module.
 */
type WebPushModule = typeof import('web-push')

export const webpush: WebPushModule =
  (webpushNamespace as unknown as { default?: WebPushModule }).default ??
  (webpushNamespace as unknown as WebPushModule)
