import { openFixture } from './src/fixture.js'
import { registerOfflineProvider } from './src/provider.js'

export const inject = ['llm']

export function apply(ctx, config = {}) {
  if (config.offlineDemo === true) ctx.effect(() => registerOfflineProvider(ctx, openFixture))
}
