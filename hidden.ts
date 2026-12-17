/**
 * The hidden input of a secret.
 *
 * The terminal writes what the human types to the output of the interface of
 * the wizard. The writer throws that echo away and shows one star per
 * character of the secret instead.
 *
 * The number of stars comes from the line of the interface, and not from the
 * characters that the terminal sends: a backspace sends three characters and
 * removes one, a paste sends many at once, and the escape sequences of the
 * terminal are not characters of the secret at all.
 */

/** The hidden input of a secret. */
export type HiddenInput = {
  /** True while a secret is typed. The stars are shown instead of the text. */
  active: boolean
  /** The number of stars that are on the screen. */
  stars: number
  /** Write what the interface of the terminal sends. */
  write(chunk: string): void
}

/**
 * The writer that hides what the human types.
 *
 * The `typed` function gives the number of characters that the human really
 * typed: it is the line of the interface of the wizard.
 */
export function createHiddenInput(
  target: NodeJS.WritableStream,
  options: { typed?: () => number } = {},
): HiddenInput {
  const typed = options.typed ?? (() => 0)
  const hidden: HiddenInput = {
    active: false,
    stars: 0,
    write(chunk: string) {
      if (!hidden.active) {
        target.write(chunk)
        return
      }
      if (chunk.includes("\n")) {
        // The line is over: the stars go with it.
        target.write("\n")
        hidden.stars = 0
        return
      }
      // The echo of the secret never reaches the screen. Only the stars do.
      const length = typed()
      if (length > hidden.stars) {
        target.write("*".repeat(length - hidden.stars))
      } else if (length < hidden.stars) {
        // A backspace removes a star: the cursor goes back over it.
        target.write("\b \b".repeat(hidden.stars - length))
      }
      hidden.stars = length
    },
  }
  return hidden
}
