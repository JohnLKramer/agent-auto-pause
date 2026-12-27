// Run as its own process by store.spec.ts: holds the lock on argv[2] and logs entering and leaving to argv[3].
import { appendFileSync } from 'node:fs'
import { withLock } from '../../codex/store.ts'

const [file, log] = process.argv.slice(2)
await withLock(file!, async () => {
  appendFileSync(log!, `+${process.pid}\n`)
  await new Promise(r => setTimeout(r, 20))
  appendFileSync(log!, `-${process.pid}\n`)
})
