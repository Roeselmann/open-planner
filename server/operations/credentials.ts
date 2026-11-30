import { createError } from 'h3'
import { z } from 'zod'
import { isInstanceAdmin } from '../utils/access'
import { agentAccessModes, agentGrantRoles } from '../../shared/types/domain'
import { agentIcons } from '../../shared/utils/agent-icons'
import { createServiceIdentity, deleteUser, findAgent, findPrincipal, findWorkspace, listAgents, setAgentAccess, setPrincipalStatus, updateServiceIdentity } from '../utils/db'
import { createApiToken, findApiToken, listApiTokens, revokeApiToken, tokenScopes } from '../utils/token'
import { checkAuthorizationRequest, createAuthorizationCode, successRedirect } from '../utils/oauth'
import { createdId, defineOperation } from './types'

const id = z.string().trim().min(1).max(64)

/* ── service identities ─────────────────────────────────────────────────── */

const agentName = z.string().trim().min(1, 'A name is required.').max(80)
const agentDescription = z.string().trim().max(500)

function requireAgent(id: string) {
  const agent = findAgent(id)
  if (!agent) throw createError({ statusCode: 404, statusMessage: 'Agent not found.' })
  return agent
}

/*
 * A service identity is what people see as an agent: a principal with no address and no
 * password that acts only through tokens minted for it, so the tickets it is given and the
 * comments it writes are its own. The operation names keep the older word.
 */

export const serviceList = defineOperation({
  name: 'service.list',
  summary: 'List the agents on this instance',
  input: z.object({}),
  requires: { scope: 'instance' },
  audit: false,
  run: () => ({ services: listAgents() })
})

export const serviceCreate = defineOperation({
  name: 'service.create',
  summary: 'Open an agent: a principal of its own that acts through tokens',
  input: z.object({ name: agentName, description: agentDescription.default(''), icon: z.enum(agentIcons).nullable().default(null) }),
  requires: { scope: 'instance' },
  audit: { targetType: 'user', targetId: createdId('service'), changes: ['name', 'description', 'icon'] },
  run: (_ctx, input) => {
    const created = createServiceIdentity(input.name, input.description)
    if (input.icon) updateServiceIdentity(created.id, { icon: input.icon })
    return { service: requireAgent(created.id) }
  }
})

export const serviceUpdate = defineOperation({
  name: 'service.update',
  summary: 'Rename an agent or change what it is for',
  input: z.object({ serviceId: id, name: agentName.optional(), description: agentDescription.optional(), icon: z.enum(agentIcons).nullable().optional() }),
  requires: { scope: 'instance' },
  audit: { targetType: 'user', targetId: input => input.serviceId, changes: ['name', 'description', 'icon'] },
  run: (_ctx, input) => {
    requireAgent(input.serviceId)
    updateServiceIdentity(input.serviceId, { name: input.name, description: input.description, icon: input.icon })
    return { service: requireAgent(input.serviceId) }
  }
})

export const serviceSetStatus = defineOperation({
  name: 'service.setStatus',
  summary: 'Enable or disable an agent',
  input: z.object({ serviceId: id, status: z.enum(['active', 'disabled']) }),
  requires: { scope: 'instance' },
  audit: { targetType: 'user', targetId: input => input.serviceId, changes: ['status'] },
  run: (_ctx, input) => {
    requireAgent(input.serviceId)
    // Disabling the principal is what stops every one of its tokens at once, so this is
    // deliberately the blunt instrument: no token has to be found and revoked individually.
    setPrincipalStatus(input.serviceId, input.status)
    return { service: requireAgent(input.serviceId) }
  }
})

export const serviceSetAccess = defineOperation({
  name: 'service.setAccess',
  summary: 'Decide how far an agent reaches: its own boards, whole workspaces, or every board',
  input: z.object({
    serviceId: id,
    mode: z.enum(agentAccessModes),
    role: z.enum(agentGrantRoles).nullish(),
    workspaces: z.array(z.object({ workspaceId: id, role: z.enum(agentGrantRoles) })).max(200).default([])
  }),
  requires: { scope: 'instance' },
  audit: { targetType: 'user', targetId: input => input.serviceId, changes: ['mode', 'role', 'workspaces'] },
  run: (_ctx, input) => {
    requireAgent(input.serviceId)
    if (input.mode === 'all' && !input.role) {
      throw createError({ statusCode: 422, statusMessage: 'Pick the role the agent holds on every board.' })
    }
    if (input.mode === 'workspaces') {
      if (!input.workspaces.length) throw createError({ statusCode: 422, statusMessage: 'Pick at least one workspace.' })
      for (const grant of input.workspaces) {
        if (!findWorkspace(grant.workspaceId)) throw createError({ statusCode: 422, statusMessage: 'That workspace does not exist.' })
      }
    }
    setAgentAccess(input.serviceId, { mode: input.mode, role: input.role, workspaces: input.workspaces })
    return { service: requireAgent(input.serviceId) }
  }
})

export const serviceDelete = defineOperation({
  name: 'service.delete',
  summary: 'Delete an agent and every token minted for it',
  input: z.object({ serviceId: id }),
  requires: { scope: 'instance' },
  audit: { targetType: 'user', targetId: input => input.serviceId },
  run: (_ctx, input) => {
    requireAgent(input.serviceId)
    // Its tokens cascade with the row. Tickets it filed or was given, and comments it wrote,
    // stay on the boards without a person behind them — the same as removing an account.
    deleteUser(input.serviceId)
    return { ok: true }
  }
})

/* ── tokens ─────────────────────────────────────────────────────────────── */

/**
 * Whose tokens the caller may see or touch. Your own always; anybody else's only as an
 * instance administrator — which is also the only way to hold a service identity's tokens,
 * since nobody can sign in as one.
 */
function requireTokenOwnership(callerId: string, isAdmin: boolean, principalId: string) {
  if (principalId !== callerId && !isAdmin) {
    throw createError({ statusCode: 403, statusMessage: 'You can only manage your own tokens.' })
  }
}

export const tokenList = defineOperation({
  name: 'token.list',
  summary: 'List API tokens',
  input: z.object({ principalId: id.optional() }),
  requires: { scope: 'authenticated' },
  audit: false,
  run: (ctx, input) => {
    const target = input.principalId ?? ctx.account.id
    requireTokenOwnership(ctx.account.id, isInstanceAdmin(ctx.account), target)
    return { tokens: listApiTokens(target) }
  }
})

/**
 * The one moment the token itself exists in the clear. Only a hash is kept, so there is no
 * way to show it again — and no way for a copy of the database to hand out working ones.
 */
export const tokenCreate = defineOperation({
  name: 'token.create',
  summary: 'Mint an API token',
  input: z.object({
    name: z.string().trim().min(1, 'A name is required.').max(80),
    principalId: id.optional(),
    /** Shown in the history as the thing that acted: "Claude Desktop", "n8n prod". */
    agentLabel: z.string().trim().max(80).nullable().optional(),
    scopes: z.array(z.enum(tokenScopes)).min(1, 'Choose at least one scope.'),
    boardId: id.nullable().optional(),
    expiresAt: z.iso.datetime().nullable().optional()
  }),
  requires: { scope: 'authenticated' },
  // The scopes and the board, never the token. It is not in the allowlist and so cannot
  // reach the log even if somebody later returns it from somewhere else.
  audit: { targetType: 'token', targetId: createdId('token'), changes: ['name', 'scopes', 'boardId', 'agentLabel', 'principalId'] },
  run: (ctx, input) => {
    const principalId = input.principalId ?? ctx.account.id
    requireTokenOwnership(ctx.account.id, isInstanceAdmin(ctx.account), principalId)

    const principal = findPrincipal(principalId)
    if (!principal) throw createError({ statusCode: 404, statusMessage: 'Account not found.' })
    if (principal.status !== 'active') throw createError({ statusCode: 409, statusMessage: 'This account is not active.' })

    // A token cannot mint a token. Otherwise a leaked read-only credential is one call away
    // from an unrestricted one, and revoking the leaked one no longer helps.
    if (ctx.actor.tokenId) throw createError({ statusCode: 403, statusMessage: 'Tokens cannot be created with a token.' })

    const minted = createApiToken({
      principalId,
      name: input.name,
      agentLabel: input.agentLabel ?? null,
      scopes: input.scopes,
      boardId: input.boardId ?? null,
      expiresAt: input.expiresAt ?? null,
      createdBy: ctx.account.id
    })
    return { token: findApiToken(minted.id)!, secret: minted.token }
  }
})

export const tokenRevoke = defineOperation({
  name: 'token.revoke',
  summary: 'Stop a token from working',
  input: z.object({ tokenId: id }),
  requires: { scope: 'authenticated' },
  audit: { targetType: 'token', targetId: input => input.tokenId },
  run: (ctx, input) => {
    const token = findApiToken(input.tokenId)
    if (!token) throw createError({ statusCode: 404, statusMessage: 'Token not found.' })
    requireTokenOwnership(ctx.account.id, isInstanceAdmin(ctx.account), token.principalId)
    // Revoking twice is not an error: the caller wanted it dead and it is.
    revokeApiToken(input.tokenId)
    return null
  }
})

/* ── OAuth consent ──────────────────────────────────────────────────────── */

/**
 * The person on the consent screen said yes. What they approve is the same thing a pasted
 * token carries — scopes as a ceiling, optionally one board, a label for the history — and
 * the same rules apply: a token cannot approve anything, and only an instance administrator
 * may connect an app as one of the agents.
 *
 * The authorization request is checked again here rather than trusted from the page, so the
 * page cannot be talked into sending a code anywhere the client never registered.
 */
export const oauthApprove = defineOperation({
  name: 'oauth.approve',
  summary: 'Let an app connect through OAuth',
  input: z.object({
    request: z.object({
      response_type: z.string().max(40).optional(),
      client_id: z.string().max(64).optional(),
      redirect_uri: z.string().max(2000).optional(),
      code_challenge: z.string().max(200).optional(),
      code_challenge_method: z.string().max(20).optional(),
      scope: z.string().max(200).optional(),
      state: z.string().max(2000).optional(),
      resource: z.string().max(2000).optional()
    }),
    origin: z.string().url(),
    principalId: id.optional(),
    scopes: z.array(z.enum(tokenScopes)).min(1, 'Choose at least one scope.'),
    boardId: id.nullable().optional(),
    agentLabel: z.string().trim().max(80).nullable().optional()
  }),
  requires: { scope: 'authenticated' },
  audit: {
    targetType: 'oauth_client',
    targetId: input => input.request.client_id ?? null,
    changes: input => ({ scopes: input.scopes, boardId: input.boardId ?? null, agentLabel: input.agentLabel ?? null, principalId: input.principalId ?? null })
  },
  run: (ctx, input) => {
    if (ctx.actor.tokenId) throw createError({ statusCode: 403, statusMessage: 'Apps cannot be approved with a token.' })

    const principalId = input.principalId ?? ctx.account.id
    requireTokenOwnership(ctx.account.id, isInstanceAdmin(ctx.account), principalId)
    const principal = findPrincipal(principalId)
    if (!principal) throw createError({ statusCode: 404, statusMessage: 'Account not found.' })
    if (principal.status !== 'active') throw createError({ statusCode: 409, statusMessage: 'This account is not active.' })

    const checked = checkAuthorizationRequest(input.request, input.origin)
    if (!checked.ok) {
      if (checked.redirectTo) return { redirectTo: checked.redirectTo }
      throw createError({ statusCode: 400, statusMessage: checked.description })
    }
    const request = checked.request
    const code = createAuthorizationCode({
      clientId: request.client.id,
      principalId,
      createdBy: ctx.account.id,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      scopes: input.scopes,
      boardId: input.boardId ?? null,
      agentLabel: input.agentLabel?.trim() || request.client.name,
      resource: request.resource
    })
    return { redirectTo: successRedirect(request.redirectUri, code, request.state, input.origin) }
  }
})
