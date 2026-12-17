import { createInterface } from "node:readline"
import { PassThrough, Writable } from "node:stream"
import { describe, expect, it } from "vitest"
import { createHiddenInput } from "../hidden.ts"

/** The output of the wizard, in a string. */
function sink(): { stream: Writable; text: () => string } {
  let output = ""
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString()
      callback()
    },
  })
  return { stream, text: () => output }
}

/**
 * The interface of the terminal, with the hidden input of a secret.
 *
 * The input is a stream and not a terminal: the interface of node reads the
 * keys of the human from it all the same, and the tests never wait for a
 * person.
 */
function hiddenInterface(): {
  input: PassThrough
  output: () => string
  stars: () => number
  close: () => void
} {
  const input = new PassThrough()
  const target = sink()
  let interface_: ReturnType<typeof createInterface> | undefined
  const hidden = createHiddenInput(target.stream, { typed: () => interface_?.line.length ?? 0 })
  const forward = new Writable({
    write(chunk, _encoding, callback) {
      hidden.write(chunk.toString())
      callback()
    },
  })
  interface_ = createInterface({ input, output: forward, terminal: true })
  hidden.active = true
  return {
    input,
    output: target.text,
    stars: () => hidden.stars,
    close: () => interface_?.close(),
  }
}

/** Let the interface of the terminal read what the human typed. */
function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe("the hidden input of a secret", () => {
  it("shows one star per character of the secret", () => {
    const { stream, text } = sink()
    let typed = 0
    const hidden = createHiddenInput(stream, { typed: () => typed })
    hidden.active = true
    typed = 5
    hidden.write("secret")
    expect(text()).toBe("*****")
  })

  it("removes a star for a backspace", () => {
    const { stream, text } = sink()
    let typed = 0
    const hidden = createHiddenInput(stream, { typed: () => typed })
    hidden.active = true
    typed = 3
    hidden.write("abc")
    typed = 2
    hidden.write("\b \b")
    expect(text()).toBe("***\b \b")
    expect(hidden.stars).toBe(2)
  })

  it("shows one star per character of a paste", () => {
    const { stream, text } = sink()
    let typed = 0
    const hidden = createHiddenInput(stream, { typed: () => typed })
    hidden.active = true
    typed = 12
    hidden.write("0123456789ab")
    expect(text()).toBe("************")
  })

  it("adds no star for a control character of the terminal", () => {
    const { stream, text } = sink()
    let typed = 0
    const hidden = createHiddenInput(stream, { typed: () => typed })
    hidden.active = true
    hidden.write("\u001b[1G")
    hidden.write("\u001b[0J")
    expect(text()).toBe("")
    expect(hidden.stars).toBe(0)
  })

  it("keeps the secret out of the output", () => {
    const { stream, text } = sink()
    let typed = 0
    const hidden = createHiddenInput(stream, { typed: () => typed })
    hidden.active = true
    typed = 6
    hidden.write("secret")
    expect(text()).not.toContain("secret")
  })

  it("shows one star per character when the human types, backspaces and pastes", async () => {
    const terminal = hiddenInterface()
    terminal.input.write("abc")
    await tick()
    expect(terminal.output()).toBe("***")

    // The terminal sends three characters for a backspace, and only one star
    // goes away.
    terminal.input.write("\b")
    await tick()
    expect(terminal.output()).toBe("***\b \b")
    expect(terminal.stars()).toBe(2)

    // A paste of many characters shows one star per character.
    terminal.input.write("0123456789")
    await tick()
    expect(terminal.output()).toBe("***\b \b**********")
    expect(terminal.stars()).toBe(12)
    expect(terminal.output()).not.toContain("abc")
    terminal.close()
  })
})
