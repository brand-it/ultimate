import { OctagonAlert } from '@lucide/solid'
import { Show } from 'solid-js'
import { Button } from '@/components/ui/button.solid.tsx'
import { renderEntry, switchConversation, useConversationId } from '@/sdk/solid'
import { ConversationRef } from '../conversations/ui.solid.tsx'
import { StoppedEntry } from './entries.shared.ts'
import type { LoopStop } from './refs.ts'

function StoppedCard(props: { stop: LoopStop; id: number }) {
  const shown = useConversationId()
  const stop = () => props.stop
  return (
    <section class="min-w-0 rounded-md border border-border border-l-2 border-l-destructive/60 bg-muted/20">
      <header class="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2 font-mono text-[11px] text-muted-foreground">
        <OctagonAlert class="size-3.5 text-destructive" />
        <Show
          when={stop().conversation !== shown()}
          fallback={
            <span class="min-w-0 text-foreground">
              <ConversationRef id={stop().conversation} title={stop().title} />
            </span>
          }
        >
          <Button
            aria-label={`Open loop-stopped conversation #${stop().conversation} from report #${props.id}`}
            class="min-w-0 shrink text-[11px] font-normal text-foreground hover:underline"
            onClick={() => switchConversation(stop().conversation)}
            size={null}
            variant={null}
          >
            <ConversationRef id={stop().conversation} title={stop().title} />
          </Button>
        </Show>
        <span>loop detected</span>
      </header>
      <div class="space-y-2 px-3 py-3 text-[13px] leading-relaxed">
        <p>
          <span class="font-mono text-[12px]">{stop().tool}</span> was called{' '}
          <span class="font-mono text-[12px]">{stop().count}</span> times in a row with the same
          arguments, so the harness stopped the run.
        </p>
        <Show when={stop().args}>
          <p class="truncate font-mono text-[11px] text-muted-foreground" title={stop().args}>
            {stop().args}
          </p>
        </Show>
      </div>
    </section>
  )
}

export const Stopped = renderEntry(StoppedEntry, (props) => (
  <StoppedCard stop={props.entry.data} id={props.entry.id} />
))
