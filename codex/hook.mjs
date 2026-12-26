// Codex runs this once per hook event. Plain JavaScript, so an older Node can still say what it needs:
// main.ts relies on Node's type stripping, on by default from 22.18.
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18)) {
  process.stdout.write(`${JSON.stringify({ systemMessage: `auto-pause needs Node 22.18 or newer (this is ${process.versions.node}), so it is off.` })}\n`)
} else {
  try {
    await import('./main.ts')
  } catch (e) {
    // main.ts prints its own errors; this is a module that failed to load, before it could.
    process.stdout.write(`${JSON.stringify({ systemMessage: `auto-pause error: ${e instanceof Error ? e.message : String(e)}` })}\n`)
  }
}
