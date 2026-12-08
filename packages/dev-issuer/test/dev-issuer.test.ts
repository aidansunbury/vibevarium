import { randomUUID } from "node:crypto"
import { base64url, decodeJwt, decodeProtectedHeader } from "jose"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startDevIssuer } from "@vibevarium/dev-issuer"
import type { DevIssuer } from "@vibevarium/dev-issuer"

let devIssuer: DevIssuer

beforeAll(async () => {
  devIssuer = await startDevIssuer({
    port: 0,
    audiences: ["my-app", "other-app"]
  })
})

afterAll(async () => {
  await devIssuer.close()
})

describe("dev-issuer", () => {
  it("serves OIDC discovery and JWKS", async () => {
    const discoveryResponse = await fetch(`${devIssuer.issuer}/.well-known/openid-configuration`)
    expect(discoveryResponse.status).toBe(200)
    const discovery = await discoveryResponse.json()
    expect(discovery).toMatchObject({
      issuer: devIssuer.issuer,
      authorization_endpoint: `${devIssuer.issuer}/authorize`,
      token_endpoint: `${devIssuer.issuer}/token`,
      jwks_uri: `${devIssuer.issuer}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"]
    })

    const jwksResponse = await fetch(discovery.jwks_uri)
    const jwks = await jwksResponse.json()
    expect(jwks.keys).toHaveLength(1)
    expect(jwks.keys[0]).toMatchObject({ kty: "RSA", alg: "RS256", use: "sig" })
    expect(jwks.keys[0].n).toEqual(expect.any(String))
    expect(jwks.keys[0].d).toBeUndefined()
  })

  it("mints honest RS256 access and ID tokens for a fake user", async () => {
    const response = await fetch(`${devIssuer.issuer}/dev/token?sub=user-1&name=Ada&aud=my-app`)
    expect(response.status).toBe(200)
    const tokens = await response.json()
    expect(tokens.token_type).toBe("Bearer")

    for (const token of [tokens.access_token, tokens.id_token]) {
      expect(decodeProtectedHeader(token)).toMatchObject({ alg: "RS256", kid: expect.any(String) })
      const claims = decodeJwt(token)
      expect(claims).toMatchObject({
        iss: devIssuer.issuer,
        sub: "user-1",
        aud: "my-app",
        name: "Ada"
      })
      expect(claims.exp! - claims.iat!).toBe(3600)
    }
  })

  it("supports authorization code with S256 PKCE", async () => {
    const verifier = randomUUID().replaceAll("-", "").repeat(2)
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
    const challenge = base64url.encode(new Uint8Array(digest))
    const authorizationUrl = new URL(`${devIssuer.issuer}/authorize`)
    authorizationUrl.searchParams.set("response_type", "code")
    authorizationUrl.searchParams.set("client_id", "my-app")
    authorizationUrl.searchParams.set("redirect_uri", "http://127.0.0.1:9999/callback")
    authorizationUrl.searchParams.set("scope", "openid profile")
    authorizationUrl.searchParams.set("code_challenge", challenge)
    authorizationUrl.searchParams.set("code_challenge_method", "S256")
    authorizationUrl.searchParams.set("state", "state-123")
    authorizationUrl.searchParams.set("nonce", "nonce-123")
    authorizationUrl.searchParams.set("sub", "pkce-user")
    authorizationUrl.searchParams.set("name", "Grace")

    const authorizationResponse = await fetch(authorizationUrl, { redirect: "manual" })
    expect(authorizationResponse.status).toBe(302)
    const callback = new URL(authorizationResponse.headers.get("location")!)
    expect(callback.searchParams.get("state")).toBe("state-123")
    expect(callback.searchParams.get("code")).toEqual(expect.any(String))

    const tokenResponse = await fetch(`${devIssuer.issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        client_id: "my-app",
        redirect_uri: "http://127.0.0.1:9999/callback",
        code_verifier: verifier
      })
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = await tokenResponse.json()
    expect(decodeJwt(tokens.id_token)).toMatchObject({
      iss: devIssuer.issuer,
      sub: "pkce-user",
      aud: "my-app",
      name: "Grace",
      nonce: "nonce-123"
    })
  })

  it("supports interactive user picker, dedicated client credentials, resource audience, refresh rotation, and logout", async () => {
    const interactive = await startDevIssuer({
      port: 0,
      audiences: ["https://api.vibevarium.local/mcp"],
      clients: [{ clientId: "vibevarium-gui", clientSecret: "gui-secret" }],
      interactiveLogin: true
    })
    try {
      const verifier = randomUUID().replaceAll("-", "").repeat(2)
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
      const challenge = base64url.encode(new Uint8Array(digest))
      const authUrl = new URL(`${interactive.issuer}/authorize`)
      authUrl.searchParams.set("response_type", "code")
      authUrl.searchParams.set("client_id", "vibevarium-gui")
      authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:4100/auth/callback")
      authUrl.searchParams.set("scope", "openid profile email offline_access")
      authUrl.searchParams.set("resource", "https://api.vibevarium.local/mcp")
      authUrl.searchParams.set("code_challenge", challenge)
      authUrl.searchParams.set("code_challenge_method", "S256")
      authUrl.searchParams.set("state", "st-1")

      const picker = await fetch(authUrl, { redirect: "manual" })
      expect(picker.status).toBe(200)
      const html = await picker.text()
      expect(html).toContain("Ada Lovelace")
      expect(html).toContain("Grace Hopper")

      const submitted = await fetch(`${interactive.issuer}/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          ...Object.fromEntries(authUrl.searchParams.entries()),
          selected_sub: "dev-admin"
        }),
        redirect: "manual"
      })
      expect(submitted.status).toBe(303)
      const callback = new URL(submitted.headers.get("location")!)
      expect(callback.searchParams.get("state")).toBe("st-1")

      const tokenResponse = await fetch(`${interactive.issuer}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          client_id: "vibevarium-gui",
          client_secret: "gui-secret",
          redirect_uri: "http://127.0.0.1:4100/auth/callback",
          code_verifier: verifier,
          resource: "https://api.vibevarium.local/mcp"
        })
      })
      expect(tokenResponse.status).toBe(200)
      const tokens = await tokenResponse.json() as {
        access_token: string
        id_token: string
        refresh_token?: string
      }
      expect(tokens.refresh_token).toEqual(expect.any(String))
      expect(decodeJwt(tokens.id_token)).toMatchObject({
        sub: "dev-admin",
        name: "Ada Lovelace",
        email: "ada@vibevarium.local",
        aud: "https://api.vibevarium.local/mcp"
      })

      const refreshed = await fetch(`${interactive.issuer}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: "vibevarium-gui",
          client_secret: "gui-secret",
          refresh_token: tokens.refresh_token!
        })
      })
      expect(refreshed.status).toBe(200)
      const refreshedTokens = await refreshed.json() as { refresh_token?: string }
      expect(refreshedTokens.refresh_token).not.toBe(tokens.refresh_token)

      const logout = await fetch(
        `${interactive.issuer}/api/logout?post_logout_redirect_uri=${encodeURIComponent("http://127.0.0.1:4100/")}`,
        { redirect: "manual" }
      )
      expect(logout.status).toBe(302)
      expect(logout.headers.get("location")).toBe("http://127.0.0.1:4100/")
    } finally {
      await interactive.close()
    }
  })
})
