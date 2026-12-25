import { open, realpath } from "node:fs/promises"
import { constants, type Dir, type Dirent, type Stats } from "node:fs"
import path from "node:path"
import { DeadlineError, remainingTime, withDeadline } from "./deadline.js"

export interface FileIO {
  open: typeof open
  realpath: (filename: string) => Promise<string>
  /** Optional embedding seams for retrieval traversal, defaulting to node:fs. */
  opendir?: (directory: string) => Promise<Pick<Dir, "read" | "close">>
  /** Legacy embedding seam. Prefer opendir to avoid materializing whole directories. */
  readdir?: (directory: string) => Promise<Dirent[]>
  lstat?: (filename: string) => Promise<Stats>
}
export interface FileTiming { totalMs: number; pathMs: number; concurrency: number }
const defaults: FileTiming = { totalMs: 5000, pathMs: 500, concurrency: 2 }

class FileAccessError extends Error {}
export function fileFailure(error: unknown): string {
  if (error instanceof DeadlineError || error instanceof FileAccessError) return error.message
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : "filesystem error"
}

/** Slots belong to underlying transactions, including their eventual cleanup. */
export class FileAccess {
  private active = 0
  constructor(readonly io: FileIO = { open, realpath: (name) => realpath(name) }, readonly timing: FileTiming = defaults) {}
  get outstanding() { return this.active }
  async canonical(filename: string, signal: AbortSignal): Promise<CanonicalPath> {
    const budget = Math.min(this.timing.pathMs, this.timing.totalMs, remainingTime(signal) / 3)
    try {
      return await this.run(signal, budget, "File path lookup", async bounded => {
        const path = await physicalPath(filename, this.io, bounded)
        bounded.throwIfAborted()
        return { path }
      })
    } catch (error) {
      signal.throwIfAborted()
      return { path: null, reason: fileFailure(error) }
    }
  }

  async run<T>(parent: AbortSignal, ms: number, stage: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    parent.throwIfAborted()
    if (ms <= 0) throw new FileAccessError("File evidence time budget exhausted")
    if (this.active >= this.timing.concurrency) throw new FileAccessError("File evidence probes busy; outstanding I/O has not settled")
    this.active++
    let started = false
    try {
      return await withDeadline(parent, ms, (signal) => {
        started = true
        return Promise.resolve().then(() => { signal.throwIfAborted(); return operation(signal) })
          .finally(() => { this.active-- })
      }, stage)
    } finally {
      if (!started) this.active--
    }
  }
}

export interface CanonicalPath { path: string | null; reason?: string }

/** The Bun host normalizes `..` before realpath, unlike Node. Resolve each
 * preceding directory physically before taking its parent, within one owned
 * probe. Directory descriptors also reject file/.. instead of selecting a decoy.
 * This inspects paths only, never directory entries or file contents. */
export async function physicalPath(filename: string, io: FileIO, signal: AbortSignal): Promise<string> {
  let pending = filename
  for (let parents = 0;; parents++) {
    signal.throwIfAborted()
    const parent = /(^|\/)\.\.(?=\/|$)/.exec(pending)
    if (!parent) return io.realpath(pending)
    if (parents >= 256) throw new FileAccessError("File path parent traversal exceeds the 256-component limit")
    const prefix = pending.slice(0, parent.index) || (pending.startsWith("/") ? "/" : ".")
    const resolved = await io.realpath(prefix)
    signal.throwIfAborted()
    const handle = await io.open(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    try {
      signal.throwIfAborted()
      const opened = await io.realpath(`/proc/self/fd/${handle.fd}`)
      signal.throwIfAborted()
      pending = `${path.dirname(opened)}/${pending.slice(parent.index + parent[0].length).replace(/^\//, "")}`
    } finally { await handle.close() }
  }
}
