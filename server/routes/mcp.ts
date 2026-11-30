import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { toWebRequest, sendWebResponse } from 'h3'
import { registerTools } from '~~/server/mcp/tools'
import { sessionActor } from '~~/server/utils/actor'

/**
 * The MCP endpoint.
 *
 * Authentication has already happened: the auth middleware accepts a bearer token on this path
 * and leaves the resolved actor on the event, so the tools below act with exactly the reach of
 * that token — an agent can never do more than the principal it acts for.
 *
 * **Stateless.** No `sessionIdGenerator`, so every request builds its own server and transport
 * and throws them away. Nothing here needs server-initiated notifications, and a session map
 * in a self-hosted single-process app is a memory leak waiting for the first client that
 * disconnects without saying goodbye. The cost is one small object per request.
 */
export default defineEventHandler(async (event) => {
  const actor = sessionActor(event)

  const server = new McpServer(
    { name: 'open-planner', version: '1.0.0' },
    {
      instructions: [
        'Open Planner is a Kanban board. Boards hold lanes, lanes hold tickets, and a ticket has',
        'a priority, an assignee, labels, a category, a to-do list and a comment thread.',
        '',
        'A to-do can be a subticket: a ticket of its own, on the same board or another board of the',
        'workspace. It is never ticked by hand — it counts as done once it sits in a lane whose',
        'isDone or isLive is true. get_ticket shows a ticket\'s subtickets in its to-dos and the tickets it is a',
        'subticket of under parents. File a new one with create_ticket and parentTicketId; link an',
        'existing one by adding its id as subticketId to the to-dos in update_ticket.',
        '',
        'A ticket\'s schedule is none, milestone, lifecycle or recurring. A milestone is an event on one day,',
        'a meeting or a go-live, given as dueDate alone. A lifecycle has two windows.',
        'startDate to dueDate is when it is worked on: dueDate is a deadline.',
        'liveFrom to liveUntil is when it is out in the world: a campaign in market, an asset until its',
        'approval expires. A campaign\'s dueDate is its go-live, not the end of its run.',
        'A milestone, a recurring ticket\'s rounds and either end of a live window can carry a time of',
        'day (dueTime, liveFromTime, liveUntilTime: HH:MM in the workspace\'s timeZone from list_boards).',
        'A ticket can wait on others (waitsOn, finish-to-start: it starts once they end). To move a',
        'plan, shift the ticket in update_ticket: everything waiting on it moves along. Dry-run it first.',
        'A recurring ticket is the same card coming round again, like a calendar series: its dueDate is',
        'the round that is on now. When the next round is due the server closes the current one — done',
        'if the card sits in a done or live lane or every to-do is ticked, otherwise missed — resets the',
        'to-dos and puts the card back in its return lane. Finish a round by moving the card to a done',
        'lane; update_ticket with closeRound starts the next one at once, and reopenRound undoes the last close.',
        '',
        'Start with list_boards, then board_overview for the board you want — lane ids, member ids',
        'and the label and category names all come from there, and inventing one will fail.',
        '',
        'Every ticket also carries a number, unique across the instance and how people refer to',
        'one in conversation. get_ticket takes it directly, so "ticket 42" needs no board.',
        '',
        'Search before creating. A comment on the ticket that already reports something is worth',
        'more than a second ticket reporting it again.',
        '',
        'Everything you do is recorded against the principal this token acts for, with your agent',
        'label beside it. That is usually a person; it can also be an agent with an account of its',
        'own — whoami says which, and then tickets assigned to that principal are your work. Call',
        'whoami if a write is refused: the token may be more restricted than the principal is.',
        '',
        'A second group of tools changes the boards themselves: create_board, update_board,',
        'delete_board (empty boards only), save_lane, delete_lane, member_candidates, set_board_member,',
        'remove_board_member, edit_label, edit_category and edit_ticket_type. They need a token with the',
        'admin scope, and the principal has to be an administrator of the board — or of the workspace,',
        'for create_board and edit_ticket_type. whoami says with canChangeStructure whether the token',
        'allows it; list_boards shows yourRole per board and per workspace. move_tickets, which puts',
        'several tickets of a board into a lane in one go, needs only editor. whats_new lists what was',
        'changed on a board\'s structure under structure.'
      ].join('\n')
    }
  )

  registerTools(server, actor, { origin: getRequestURL(event).origin })

  const transport = new WebStandardStreamableHTTPServerTransport({
    // Stateless: see above.
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  })

  try {
    await server.connect(transport)
    const response = await transport.handleRequest(toWebRequest(event))
    return sendWebResponse(event, response)
  } finally {
    // Both directions, so a client that vanishes mid-request leaves nothing behind.
    await transport.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  }
})
