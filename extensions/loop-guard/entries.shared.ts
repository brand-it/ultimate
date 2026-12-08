import { defineEntry } from '@earendil-works/pi-durable'
import type { LoopNudge, LoopStop } from './refs.ts'

export const NudgeEntry = defineEntry<LoopNudge>('loop-guard.nudge')

export const StoppedEntry = defineEntry<LoopStop>('loop-guard.stopped')
