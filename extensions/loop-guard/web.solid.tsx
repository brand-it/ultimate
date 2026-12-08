import { attention, defineWebExtension } from '@/sdk/solid'
import { Nudge } from './nudge.solid.tsx'
import { Stopped } from './stopped.solid.tsx'

export default defineWebExtension({
  entries: {
    'loop-guard.nudge': Nudge,
    'loop-guard.stopped': attention(Stopped),
  },
})
