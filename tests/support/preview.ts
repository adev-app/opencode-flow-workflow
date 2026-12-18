// The preview of the worktree, for the tests of the categories.
//
// The tests of the categories run against the preview of the worktree: its
// URL is in FLOW_DEV_URL and the certificate of the machine is in
// FLOW_PROXY_CA. The proxy of the machine asks for a password, and the
// password is the one of the machine.
//
// The tests never start a server of their own: a test that starts a server
// does not test the preview.

import { X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import type { TLSSocket } from "node:tls"
import { proxyPassword } from "../../proxy.ts"

export type PreviewAnswer = {
  status: number
  body: string
  headers: Record<string, string | string[] | undefined>
  /** The certificate of the peer, when the answer came over TLS. */
  peer?: X509Certificate
}

/** The URL of the preview of the worktree. */
export function previewUrl(): string {
  const url = process.env.FLOW_DEV_URL?.trim()
  if (!url) {
    throw new Error(
      "The tests of the categories need FLOW_DEV_URL: the URL of the preview of the worktree.",
    )
  }
  return url
}

/**
 * Ask the preview of the worktree.
 *
 * The answer carries the certificate of the peer, so that a test can check
 * that the machine serves the preview with the certificate of the machine.
 */
export function askPreview(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<PreviewAnswer> {
  const url = new URL(path, previewUrl())
  const password = proxyPassword()
  const headers: Record<string, string> = {}
  if (password) {
    headers.authorization = `Basic ${Buffer.from(`flow:${password}`).toString("base64")}`
  }
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  if (body !== undefined) headers["content-type"] = "application/json"
  const send = url.protocol === "https:" ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const request = send(url, { method: options.method ?? "GET", headers }, (response) => {
      // The socket is gone when the answer ends, so the certificate of the
      // peer is read as soon as the answer comes.
      const socket = response.socket as TLSSocket | null
      const raw = socket && typeof socket.getPeerCertificate === "function"
        ? socket.getPeerCertificate(true)?.raw
        : undefined
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          headers: response.headers,
          ...(raw ? { peer: new X509Certificate(raw) } : {}),
        })
      })
    })
    request.on("error", reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

/** The certificate of the machine, when the machine has one. */
export function machineCertificate(): X509Certificate | undefined {
  const path = process.env.FLOW_PROXY_CA?.trim()
  if (!path) return undefined
  try {
    return new X509Certificate(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

/** The tools of the plugin, as the preview of the worktree serves them. */
export type PreviewTool = {
  name: string
  description: string
  input: unknown
}

/** The tools of the plugin, read from the preview of the worktree. */
export async function toolsOfThePreview(): Promise<PreviewTool[]> {
  const answer = await askPreview("/tools")
  if (answer.status !== 200) {
    throw new Error(`The preview of the worktree answered with the status ${answer.status} on /tools.`)
  }
  return JSON.parse(answer.body) as PreviewTool[]
}
