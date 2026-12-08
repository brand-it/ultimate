import { Repeat } from '@lucide/solid'
import { renderEntry } from '@/sdk/solid'
import { NudgeEntry } from './entries.shared.ts'

export const Nudge = renderEntry(NudgeEntry, (props) => (
  <p class="flex items-start gap-1.5 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[12px] leading-relaxed text-warning">
    <Repeat class="mt-0.5 size-3.5 shrink-0" />
    <span>
      Loop guard: <span class="font-mono">{props.entry.data.tool}</span> was called{' '}
      <span class="font-mono">{props.entry.data.count}</span> times in a row with the same arguments
      — the harness asked the run to stop repeating it.
    </span>
  </p>
))
