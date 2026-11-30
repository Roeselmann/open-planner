<script setup lang="ts">
import { ArrowRight, Bot, Link2, ShieldCheck, TriangleAlert, X } from '@lucide/vue'

/**
 * The OAuth consent screen: an app such as Claude asks to act on this person's boards.
 *
 * It decides the same things a hand-made API token does — what it may do, which board, under
 * which name it shows up in the history — so that an approved app and a pasted token are the
 * same kind of credential afterwards, revocable from the same list.
 *
 * The one thing on this screen the app cannot choose for itself is where it sends the person
 * back to. That is shown plainly, because it is how somebody spots an app that only calls
 * itself "Claude".
 */

interface AuthorizeInfo {
  ok: true
  origin: string
  client: { id: string; name: string; clientUri: string | null; redirectHost: string }
  requestedScopes: string[]
  agents: Array<{ id: string; name: string; icon: string | null }>
}
interface AuthorizeProblem {
  ok: false
  error: string
  description: string
  redirectTo: string | null
}

const appName = useAppName()
const route = useRoute()
const { user, logout } = useAuth()
const { notify } = useNotify()

const requestKeys = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'scope', 'state', 'resource'] as const
const request = computed(() => {
  const picked: Record<string, string> = {}
  for (const key of requestKeys) {
    const value = route.query[key]
    if (typeof value === 'string') picked[key] = value
  }
  return picked
})

const { data, error: loadError } = await useFetch<AuthorizeInfo | AuthorizeProblem>('/api/oauth/authorize', { query: request })
const boards = await loadBoards().catch(() => [])

const info = computed(() => (data.value?.ok ? data.value : null))
const problem = computed(() => (data.value && !data.value.ok ? data.value : null))

/** An invalid request the app can be told about goes straight back to it, as the spec asks. */
onMounted(() => {
  if (problem.value?.redirectTo) window.location.replace(problem.value.redirectTo)
})

const scopeHelp: Record<string, string> = {
  read: 'See boards, tickets and comments.',
  write: 'Create, edit, move and comment.',
  admin: 'Change lanes, labels and members on boards you administer.',
}

const form = reactive({
  principalId: '',
  scopes: [] as string[],
  boardId: '',
  agentLabel: '',
})

watchEffect(() => {
  if (!info.value || form.scopes.length) return
  // What the app asked for, or the everyday pair when it asked for nothing in particular.
  form.scopes = info.value.requestedScopes.length ? [...info.value.requestedScopes] : ['read', 'write']
  form.agentLabel = info.value.client.name
})

function toggleScope(scope: string) {
  form.scopes = form.scopes.includes(scope) ? form.scopes.filter(held => held !== scope) : [...form.scopes, scope]
}

const actingAs = computed(() => info.value?.agents.find(agent => agent.id === form.principalId) ?? null)
const holder = computed(() => actingAs.value?.name ?? 'you')

const submitting = ref<'allow' | 'deny' | null>(null)

async function decide(decision: 'allow' | 'deny') {
  if (submitting.value) return
  submitting.value = decision
  try {
    const result = await $fetch<{ redirectTo: string }>('/api/oauth/authorize', {
      method: 'POST',
      body: {
        decision,
        request: request.value,
        principalId: form.principalId || undefined,
        scopes: form.scopes,
        boardId: form.boardId || null,
        agentLabel: form.agentLabel.trim() || null,
      },
    })
    window.location.assign(result.redirectTo)
  } catch (error) {
    notify('error', errorText(error))
    submitting.value = null
  }
}

async function switchAccount() {
  await logout(route.fullPath)
}

useHead({ title: computed(() => `Connect ${info.value?.client.name ?? 'an app'} · ${appName}`) })
</script>

<template>
  <main class="relative grid min-h-screen place-items-center overflow-hidden px-4 py-10">
    <div class="pointer-events-none absolute -left-24 -top-24 size-96 rounded-full bg-[var(--accent)] opacity-[.09] blur-3xl" />
    <div class="pointer-events-none absolute -bottom-32 -right-28 size-[28rem] rounded-full bg-[var(--glow)] opacity-[.08] blur-3xl" />

    <section class="relative w-full max-w-[480px]">
      <div v-if="info" class="surface-strong rounded-[28px] p-6 shadow-2xl shadow-black/5 sm:p-8">
        <div class="mb-6 flex items-center gap-3">
          <span class="grid size-11 shrink-0 place-items-center rounded-2xl bg-[var(--accent-soft)] text-[var(--accent)]"><Bot :size="22" aria-hidden="true" /></span>
          <Link2 :size="16" class="muted shrink-0" aria-hidden="true" />
          <span class="grid size-11 shrink-0 place-items-center rounded-2xl bg-[var(--primary)] text-[var(--primary-ink)]"><ShieldCheck :size="22" aria-hidden="true" /></span>
        </div>

        <h1 class="text-2xl font-bold tracking-[-.04em]">
          {{ info.client.name }} wants to connect to {{ appName }}
        </h1>
        <p class="muted mt-2 text-sm leading-relaxed">
          It will work on the boards {{ holder === 'you' ? 'you can reach' : `${holder} can reach` }}, and everything it does
          is recorded against {{ holder === 'you' ? 'you' : holder }} as “via {{ form.agentLabel.trim() || info.client.name }}”.
        </p>

        <p class="mt-4 flex items-start gap-2 rounded-xl bg-[var(--accent-soft)] px-3 py-2.5 text-sm">
          <ArrowRight :size="16" class="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Afterwards you go back to <strong class="font-semibold break-all">{{ info.client.redirectHost }}</strong>.
            Only allow this if that is the app you started from.
          </span>
        </p>

        <form class="mt-6 space-y-5" @submit.prevent="decide('allow')">
          <label v-if="info.agents.length" class="block">
            <span class="mb-2 block text-xs font-bold uppercase tracking-[.08em]">Connect as</span>
            <select v-model="form.principalId" class="focus-ring h-11 w-full rounded-xl border border-[var(--line)] bg-[var(--panel)] px-3 text-sm outline-none">
              <option value="">Yourself ({{ user ? displayName(user) : 'signed-in account' }})</option>
              <option v-for="agent in info.agents" :key="agent.id" :value="agent.id">Agent: {{ agent.name }}</option>
            </select>
            <span class="muted mt-1.5 block text-xs">As an administrator you can hand the app to one of the agents, so it works under that agent’s name and reach instead of yours.</span>
          </label>

          <fieldset>
            <legend class="mb-2 block text-xs font-bold uppercase tracking-[.08em]">What it may do</legend>
            <div class="space-y-1.5">
              <label v-for="(help, scope) in scopeHelp" :key="scope" class="flex cursor-pointer items-start gap-2.5 text-sm">
                <input type="checkbox" :checked="form.scopes.includes(scope)" class="focus-ring mt-0.5 size-4 rounded" @change="toggleScope(scope)">
                <span><strong class="font-semibold capitalize">{{ scope }}</strong> <span class="muted">— {{ help }}</span></span>
              </label>
            </div>
            <p class="muted mt-2 text-xs">
              A ceiling, not a grant: the app can never do more than {{ holder }} can.
            </p>
          </fieldset>

          <label v-if="!actingAs && boards.length" class="block">
            <span class="mb-2 block text-xs font-bold uppercase tracking-[.08em]">Limit to one board</span>
            <select v-model="form.boardId" class="focus-ring h-11 w-full rounded-xl border border-[var(--line)] bg-[var(--panel)] px-3 text-sm outline-none">
              <option value="">Every board you can reach</option>
              <option v-for="board in boards" :key="board.id" :value="board.id">{{ board.name }}</option>
            </select>
          </label>

          <label class="block">
            <span class="mb-2 block text-xs font-bold uppercase tracking-[.08em]">Shown in history as</span>
            <input v-model="form.agentLabel" maxlength="80" class="focus-ring h-11 w-full rounded-xl border border-[var(--line)] bg-[var(--panel)] px-3 text-sm outline-none">
          </label>

          <div class="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
            <button
              type="button"
              :disabled="Boolean(submitting)"
              class="focus-ring flex h-11 items-center justify-center gap-1.5 rounded-xl px-4 text-sm font-semibold transition hover:bg-[var(--accent-soft)] disabled:opacity-50"
              @click="decide('deny')"
            >
              <X :size="15" aria-hidden="true" /> {{ submitting === 'deny' ? 'Cancelling…' : 'Cancel' }}
            </button>
            <button
              :disabled="Boolean(submitting) || !form.scopes.length"
              class="focus-ring flex h-11 items-center justify-center gap-1.5 rounded-xl bg-[var(--primary)] px-5 text-sm font-semibold text-[var(--primary-ink)] transition hover:opacity-85 disabled:opacity-50"
            >
              {{ submitting === 'allow' ? 'Connecting…' : `Allow ${info.client.name}` }}
            </button>
          </div>
        </form>

        <p class="muted mt-6 border-t border-[var(--line)] pt-4 text-xs leading-relaxed">
          Signed in as {{ user ? displayName(user) : '…' }}.
          <button type="button" class="focus-ring rounded font-semibold underline underline-offset-2" @click="switchAccount">Use another account</button>.
          You can disconnect the app at any time under Profile → Integrations.
        </p>
      </div>

      <div v-else-if="problem && !problem.redirectTo" class="surface-strong rounded-[28px] p-6 shadow-2xl shadow-black/5 sm:p-8">
        <span class="mb-4 grid size-10 place-items-center rounded-xl bg-rose-500/10 text-rose-600"><TriangleAlert :size="19" aria-hidden="true" /></span>
        <h1 class="text-2xl font-bold tracking-[-.04em]">This connection cannot go ahead</h1>
        <p class="muted mt-2 text-sm leading-relaxed">{{ problem.description }}</p>
        <NuxtLink to="/" class="focus-ring mt-6 inline-flex h-11 items-center gap-1.5 rounded-xl bg-[var(--primary)] px-4 text-sm font-semibold text-[var(--primary-ink)]">
          Go to {{ appName }}
        </NuxtLink>
      </div>

      <div v-else-if="problem" class="surface-strong rounded-[28px] p-6 text-sm sm:p-8">
        Sending you back to the app…
      </div>

      <div v-else-if="loadError" class="surface-strong rounded-[28px] p-6 text-sm sm:p-8">
        {{ errorText(loadError) }}
      </div>
    </section>
  </main>
</template>
