import assert from "node:assert/strict"
import { createRequire, registerHooks } from "node:module"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin/tui"
import { HueStep, MarkdownToken, resolveTheme, SyntaxToken } from "@opencode/theme/tui"
import { CodeRenderable, MarkdownRenderable, type SyntaxStyle } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"
import { render } from "@opentui/solid"

const require = createRequire(import.meta.url)
const solid: typeof import("solid-js") = await import(import.meta.resolve("solid-js/dist/solid.js"))

// Use the universal JSX transform and the same reactive Solid instance as OpenTUI under Node.
async function loadDescription() {
  const url = new URL("../src/review-description.tsx", import.meta.url)
  const { transformFileSync } = require("@babel/core")
  const { code } = transformFileSync(fileURLToPath(url), {
    babelrc: false, configFile: false,
    presets: [["babel-preset-solid", { moduleName: "@opentui/solid", generate: "universal" }],
      ["@babel/preset-typescript", { allExtensions: true, isTSX: true }]],
  })
  const hooks = registerHooks({
    resolve(name, context, next) {
      return next(context.parentURL === url.href && name === "solid-js" ? "solid-js/dist/solid.js" : name, context)
    },
    load(name, context, next) {
      return name === url.href ? { format: "module", shortCircuit: true, source: code } : next(name, context)
    },
  })
  try { return await import("../src/review-description.js") }
  finally { hooks.deregister() }
}

function theme(heading: string) {
  const base = "#eeeeee"
  const colors = <T extends string | number>(names: readonly T[]) =>
    Object.fromEntries(names.map(name => [name, base])) as Record<T, string>
  const accent = colors(HueStep.literals)
  const action = { primary: { base }, secondary: { base }, destructive: { base } }
  const feedback = { error: { base }, warning: { base }, success: { base }, info: { base } }
  const diff = { added: base, removed: base, context: base }
  return resolveTheme({
    hue: { accent, neutral: accent, interactive: accent }, categorical: ["accent"],
    text: { base, muted: base, feedback, action, formfield: { base } },
    background: { base: "transparent", raised: { base, high: base, max: base }, feedback, action, formfield: { base } },
    border: { base }, scrollbar: { base },
    diff: { text: { ...diff, hunkHeader: base }, background: diff, highlight: diff, lineNumber: { text: base, background: diff } },
    syntax: colors(SyntaxToken.literals), markdown: { ...colors(MarkdownToken.literals), heading },
  })
}

test("hidden review Markdown updates its code fence synchronously and retires styles after highlighting", async t => {
  const { HostReviewDescription } = await loadDescription()
  const ui = await createTestRenderer({ width: 40, height: 6 })
  t.after(ui.dispose)
  const parser = new MockTreeSitterClient()
  t.after(() => parser.destroy())
  const [current, change] = solid.createSignal(theme("#ff6600"))
  const context = { renderer: ui.renderer, get theme() { return current() } } as Plugin.Context
  let markdown!: MarkdownRenderable, unmount!: () => void
  await render(() => solid.createRoot(dispose => {
    unmount = dispose
    return HostReviewDescription({
      context, text: "# Report\n\n```js\nexample\n```", streaming: false,
      ref(value) {
        markdown = value
        value.treeSitterClient = parser
      },
    })
  }), ui.renderer)
  const checkFrame = async () => {
    await ui.renderOnce()
    const heading = ui.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.trim() === "Report")
    assert.deepEqual(heading?.fg.toInts(), current().markdown.heading.toInts())
    assert.match(ui.captureCharFrame(), /example/)
    assert.ok(parser.isHighlighting())
  }
  const checkRetirement = async (style: SyntaxStyle, highlight: Promise<void>) => {
    // Drain the component's promise continuations and wait for the native scene separately.
    await ui.flush()
    await ui.renderer.idle()
    assert.ok(style.getStyleCount() > 0, "a pending highlight still owns the detached style")
    parser.resolveHighlightOnce()
    await highlight
    await ui.flush()
    await ui.renderer.idle()
    assert.throws(() => style.getStyleCount(), /destroyed/)
  }

  await checkFrame()
  assert.ok(markdown instanceof MarkdownRenderable)
  const code = markdown.getChildren().find(child => child instanceof CodeRenderable)
  assert.ok(code)
  const first = markdown.syntaxStyle
  assert.ok(code.syntaxStyle === first)
  const initialHighlight = code.highlightingDone

  markdown.visible = false
  await ui.renderOnce()
  assert.doesNotMatch(ui.captureCharFrame(), /Report|example/)
  change(theme("#00ccff"))
  const second = markdown.syntaxStyle
  assert.ok(second !== first)
  assert.ok(code.syntaxStyle === second, "the hidden fence must release the old style before another paint")
  await checkRetirement(first, initialHighlight)
  markdown.visible = true
  await checkFrame()

  const finalHighlight = code.highlightingDone
  unmount()
  assert.ok(markdown.isDestroyed && code.isDestroyed)
  await checkRetirement(second, finalHighlight)
})
