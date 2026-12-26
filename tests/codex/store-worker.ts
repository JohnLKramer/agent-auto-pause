// Run as its own process by store.spec.ts: one withState call that records argv[4] as a user text.
import { withState } from '../../codex/store.ts'

const [dataDir, sessionId, text] = process.argv.slice(2)
await withState(dataDir!, sessionId!, async (_state, extra) => {
  // Widen the read-modify-write window so a missing lock would lose updates.
  await new Promise(r => setTimeout(r, 5))
  extra.userTexts.push(text!)
})
