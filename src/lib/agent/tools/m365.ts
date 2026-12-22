import { tool } from "ai";
import { z } from "zod";
import { graphFetch } from "@/lib/auth/entra";
import type { AgentCtx, ToolEntry } from "../types";

type GraphList<T> = { value: T[] };
type GraphTime = { dateTime: string; timeZone?: string };

/** Graph sends the time without an offset and names its zone separately (UTC unless the request asks for another). */
const eventTime = (t: GraphTime) => {
  const time = t.dateTime.replace(/\.\d+$/, "");
  return !t.timeZone || t.timeZone === "UTC" ? `${time}Z` : `${time} (${t.timeZone})`;
};

/** Microsoft 365 connector using the signed-in user's delegated Entra token (acts as the user). */
export function m365Tools(ctx: AgentCtx): ToolEntry[] {
  const uid = ctx.principal.user.id;
  return [
    {
      name: "m365_search_mail",
      key: "m365",
      tool: tool({
        description: "Search the user's Outlook mailbox. Returns subject, sender, date and a preview.",
        inputSchema: z.object({ query: z.string(), top: z.number().int().min(1).max(25).optional() }),
        execute: async ({ query, top }, { abortSignal }) => {
          abortSignal?.throwIfAborted();
          const r = await graphFetch<GraphList<{ id: string; subject: string; from?: { emailAddress: { name: string; address: string } }; receivedDateTime: string; bodyPreview: string; webLink: string }>>(
            uid,
            `/me/messages?$search="${encodeURIComponent(query.replace(/"/g, ""))}"&$top=${top ?? 10}&$select=subject,from,receivedDateTime,bodyPreview,webLink`,
            { signal: abortSignal },
          );
          return {
            messages: r.value.map((m) => ({
              subject: m.subject,
              from: m.from?.emailAddress.name,
              received: m.receivedDateTime,
              preview: m.bodyPreview,
              link: m.webLink,
            })),
          };
        },
      }),
    },
    {
      name: "m365_calendar",
      key: "m365",
      tool: tool({
        description: "List the user's calendar events between two ISO date-times (include a UTC offset; without one they are read as UTC). Event times ending in Z are UTC: convert them to the user's time zone when you know it, else say they are UTC. All-day events have dates only, and their end date is the day after the last day.",
        inputSchema: z.object({ start: z.string(), end: z.string() }),
        execute: async ({ start, end }, { abortSignal }) => {
          abortSignal?.throwIfAborted();
          const r = await graphFetch<GraphList<{ subject: string; isAllDay?: boolean; start: GraphTime; end: GraphTime; location?: { displayName: string }; organizer?: { emailAddress: { name: string } }; webLink: string }>>(
            uid,
            `/me/calendarView?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}&$top=50&$select=subject,isAllDay,start,end,location,organizer,webLink&$orderby=start/dateTime`,
            { signal: abortSignal },
          );
          return {
            events: r.value.map((e) => ({
              subject: e.subject,
              // An all-day event is a calendar date, not a moment: converting its midnight could move it to another day.
              ...(e.isAllDay
                ? { allDay: true, start: e.start.dateTime.slice(0, 10), end: e.end.dateTime.slice(0, 10) }
                : { start: eventTime(e.start), end: eventTime(e.end) }),
              location: e.location?.displayName,
              organizer: e.organizer?.emailAddress.name,
              link: e.webLink,
            })),
          };
        },
      }),
    },
    {
      name: "m365_search_files",
      key: "m365",
      tool: tool({
        description: "Search SharePoint and OneDrive files the user can access.",
        inputSchema: z.object({ query: z.string() }),
        execute: async ({ query }, { abortSignal }) => {
          abortSignal?.throwIfAborted();
          const r = await graphFetch<{ value: { hitsContainers: { hits?: { summary: string; resource: { name?: string; webUrl?: string; lastModifiedDateTime?: string } }[] }[] }[] }>(
            uid,
            "/search/query",
            {
              method: "POST",
              signal: abortSignal,
              body: JSON.stringify({ requests: [{ entityTypes: ["driveItem", "listItem"], query: { queryString: query }, size: 10 }] }),
            },
          );
          const hits = r.value.flatMap((v) => v.hitsContainers.flatMap((c) => c.hits ?? []));
          return {
            files: hits.map((h) => ({ name: h.resource.name, url: h.resource.webUrl, modified: h.resource.lastModifiedDateTime, summary: h.summary })),
          };
        },
      }),
    },
    {
      name: "m365_send_mail",
      key: "m365",
      sensitive: true,
      tool: tool({
        description: "Send an email as the user. Always requires the user's approval.",
        inputSchema: z.object({
          to: z.array(z.string().email()).min(1),
          subject: z.string(),
          body: z.string().describe("Plain text body"),
        }),
        execute: async ({ to, subject, body }, { abortSignal }) => {
          abortSignal?.throwIfAborted();
          await graphFetch(uid, "/me/sendMail", {
            method: "POST",
            signal: abortSignal,
            body: JSON.stringify({
              message: {
                subject,
                body: { contentType: "Text", content: body },
                toRecipients: to.map((address) => ({ emailAddress: { address } })),
              },
            }),
          });
          return { sent: true, to };
        },
      }),
    },
  ];
}
