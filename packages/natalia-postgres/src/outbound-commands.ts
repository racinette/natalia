import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { ChannelSendResult } from "natalia";
import type {
  PrimitivePlaneTarget,
  ScheduleCreateRecordInput,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
} from "natalia/driver";
import type { BackendContext } from "./context";
import {
  faultJsonb,
  jsonb,
  notify,
  now,
  run,
  secondsFromNow,
  timestamptz,
} from "./kysely";
import { sanitizePgJsonb } from "./pg-storable";
import { nataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

/**
 * Operations of other parts of the backend that outbound commands are applied
 * through. Each runs on the executor of the transaction applying the command.
 */
export interface OutboundCommandDeps {
  startWorkflow(
    exec: SqlExecutor,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult>;
  sendChannelMessage(
    exec: SqlExecutor,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult>;
  createSchedule(
    exec: SqlExecutor,
    input: ScheduleCreateRecordInput,
  ): Promise<unknown>;
  pauseSchedule(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<unknown>;
  resumeSchedule(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ): Promise<unknown>;
  deleteSchedule(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<unknown>;
}

/** Whether `commands` contains any `start_external` command whose target ID must be stamped onto its event. */
export function hasStartExternalCommands(
  commands: readonly WorkflowOutboundCommand[] | undefined,
): boolean {
  return commands?.some((cmd) => cmd.kind === "start_external") ?? false;
}

/**
 * Stamp `targetWorkflowId` (returned by `startWorkflow` for each `start_external`
 * command, in order) onto the corresponding `"outbound_command"` events so
 * external lineage queries read directly from the workflow event log.
 */
export function enrichStartExternalEvents(
  newEvents: readonly WorkflowNewEventInput[],
  startedExternalIds: readonly string[],
): readonly WorkflowNewEventInput[] {
  if (startedExternalIds.length === 0 || newEvents.length === 0) {
    return newEvents;
  }
  let idx = 0;
  return newEvents.map((ev) => {
    if (
      ev.kind === "outbound_command" &&
      ev.payload !== null &&
      typeof ev.payload === "object" &&
      (ev.payload as { readonly cmdKind?: unknown }).cmdKind === "start_external" &&
      idx < startedExternalIds.length
    ) {
      const targetWorkflowId = startedExternalIds[idx++]!;
      return {
        ...ev,
        payload: {
          ...(ev.payload as Record<string, unknown>),
          targetWorkflowId,
        },
      };
    }
    return ev;
  });
}

/** Append `newEvents` to `workflow_events_live` for `workflowId`. */
export async function insertWorkflowEvents<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  workflowId: string,
  newEvents: readonly WorkflowNewEventInput[],
): Promise<void> {
  if (newEvents.length === 0) return;
  const db = nataliaDb(ctx);
  await run(
    tx,
    db.insertInto("workflow_events_live").values(
      newEvents.map((ev) => ({
        created_at: now,
        workflow_id: workflowId,
        seq: ev.seq,
        kind: ev.kind,
        slot: ev.slot ?? null,
        payload:
          ev.kind === "step_attempt_ended"
            ? faultJsonb(ev.payload)
            : jsonb(ev.payload),
      })),
    ),
  );
}

/**
 * `newEvents` as a set of rows `e(value)`, for appending them in the same
 * statement as another write: select from it joined to that write's
 * returned rows, with {@link eventColumns}.
 */
export function eventRows(newEvents: readonly WorkflowNewEventInput[]) {
  return sql<{ value: unknown }>`jsonb_array_elements(${jsonb(
    newEvents.map((ev) => ({
      seq: ev.seq,
      kind: ev.kind,
      slot: ev.slot ?? null,
      // An undefined payload is left out, and reads back as SQL NULL.
      // Sanitize `step_attempt_ended` fault payloads so thrown error text
      // containing U+0000 never fails persistence.
      payload:
        ev.kind === "step_attempt_ended"
          ? sanitizePgJsonb(ev.payload)
          : ev.payload,
    })),
  )})`.as("e");
}

/** The event columns of a row of {@link eventRows}, but its workflow id. */
export const eventColumns = [
  now.as("created_at"),
  sql<number>`(e.value->>'seq')::int`.as("seq"),
  sql<string>`e.value->>'kind'`.as("kind"),
  sql<string | null>`e.value->>'slot'`.as("slot"),
  sql<string | null>`e.value->'payload'`.as("payload"),
] as const;

/** Whether any of `newEvents` changes what watchers of the instance observe. */
export function hasWatchRelevantEvents(
  newEvents: readonly WorkflowNewEventInput[],
): boolean {
  return newEvents.some(
    (ev) =>
      ev.kind === "stream_written" ||
      ev.kind === "event_set" ||
      ev.kind === "attribute_set",
  );
}

type QueueEnqueueCommand = Extract<
  WorkflowOutboundCommand,
  { kind: "queue_enqueue" }
>;

async function enqueueQueueMessage<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  cmd: QueueEnqueueCommand,
): Promise<void> {
  const messageId = randomUUID();
  const { delaySeconds, ttlSeconds, expiresAt } = cmd;

  // An absolute time wins over a relative one, for both eligibility and expiry.
  const eligibleAt = cmd.eligibleAt
    ? timestamptz(cmd.eligibleAt)
    : delaySeconds != null && delaySeconds > 0
      ? secondsFromNow(delaySeconds)
      : now;
  const baseEligibleAt = sql.ref<Date>("base.eligible_at");

  // The TTL window runs from the moment the message becomes eligible.
  const expiry = expiresAt
    ? {
        expiresAt: timestamptz<Date | null>(expiresAt),
        windowSecs: sql<
          number | null
        >`greatest(0, extract(epoch from (${timestamptz(expiresAt)} - ${baseEligibleAt})))`,
      }
    : ttlSeconds != null
      ? {
          expiresAt: sql<Date | null>`${baseEligibleAt} + make_interval(secs => ${ttlSeconds}::double precision)`,
          windowSecs: sql<number | null>`${ttlSeconds}::double precision`,
        }
      : {
          expiresAt: sql<Date | null>`null::timestamptz`,
          windowSecs: sql<number | null>`null::double precision`,
        };

  const channel = ctx.channels.queue(cmd.queueName);
  await run(
    tx,
    nataliaDb(ctx)
      .with("base", (qb) => qb.selectNoFrom(eligibleAt.as("eligible_at")))
      .with("inserted", (qb) =>
        qb
          .insertInto("queue_messages_live")
          .columns([
            "id",
            "queue_name",
            "payload",
            "priority",
            "eligible_at",
            "expires_at",
            "original_window_secs",
            "created_at",
          ])
          .expression((eb) =>
            eb
              .selectFrom("base")
              .select([
                eb.val(messageId).as("id"),
                eb.cast<string>(eb.val(cmd.queueName), "text").as("queue_name"),
                jsonb(cmd.payload).as("payload"),
                eb.cast<number>(eb.val(cmd.priority), "integer").as("priority"),
                "base.eligible_at",
                expiry.expiresAt.as("expires_at"),
                expiry.windowSecs.as("original_window_secs"),
                now.as("created_at"),
              ]),
          )
          .returning("id"),
      )
      .selectFrom("inserted")
      .select(
        sql<void>`pg_notify(${channel}::text, ${messageId}::text)`.as(
          "notified",
        ),
      ),
  );
}

type ChannelSendChildCommand = Extract<
  WorkflowOutboundCommand,
  { kind: "channel_send_child" }
>;

async function sendChannelMessageToChild<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  cmd: ChannelSendChildCommand,
): Promise<void> {
  const db = nataliaDb(ctx);

  // A send to a child that already settled is dropped. Otherwise the message
  // is enqueued even when the child has no row yet: a parent-to-child send
  // inside `ctx.scope` may race ahead of the child's initial insert.
  const liveChild = await run(
    tx,
    db
      .selectFrom("workflows_live")
      .select("status")
      .where("id", "=", cmd.childId)
      .where("kind", "=", "child")
      .limit(1),
  );
  const live = liveChild.rows[0];
  if (live) {
    if (
      live.status === "completed" ||
      live.status === "failed" ||
      live.status === "terminated"
    ) {
      return;
    }
  } else {
    const archivedChild = await run(
      tx,
      db
        .selectFrom("workflows_archive")
        .select((eb) => eb.lit(1).as("one"))
        .where("id", "=", cmd.childId)
        .where("kind", "=", "child")
        .limit(1),
    );
    if (archivedChild.rowCount > 0) return;
  }

  await run(
    tx,
    db.insertInto("workflow_channels_live").values({
      created_at: now,
      root_id: cmd.rootWorkflowId,
      target_id: cmd.childId,
      channel: cmd.channel,
      payload: jsonb(cmd.payload),
    }),
  );
  await notify(tx, ctx.channels.workflowChannelMessage, cmd.childId);
}

/**
 * Apply the side effects a workflow instance recorded for other instances,
 * queues, topics and schedules, in order, inside the transaction `tx` that
 * commits the instance's own progress.
 *
 * Returns the started workflow IDs of any `start_external` commands, in order,
 * so the caller can stamp them onto its `"outbound_command"` events.
 */
export async function executeOutboundCommands<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: OutboundCommandDeps,
  tx: SqlExecutor,
  commands: readonly WorkflowOutboundCommand[] | undefined,
): Promise<string[]> {
  const startedExternalIds: string[] = [];
  if (!commands || commands.length === 0) return startedExternalIds;

  for (const cmd of commands) {
    switch (cmd.kind) {
      case "start_external": {
        const started = await deps.startWorkflow(tx, {
          definitionName: cmd.targetDefinitionName,
          idempotencyKey: cmd.idempotencyKey,
          args: cmd.args,
          metadata: cmd.metadata,
          scheduledAt: cmd.scheduledAt,
          deadlineAt: cmd.deadlineAt,
          seed: cmd.seed,
        });
        startedExternalIds.push(started.id);
        break;
      }
      case "channel_send_external": {
        await deps.sendChannelMessage(
          tx,
          {
            kind: "workflow",
            definitionName: cmd.targetDefinitionName,
            idempotencyKey: cmd.targetIdempotencyKey,
          },
          cmd.channel,
          cmd.payload,
        );
        break;
      }
      case "channel_send_child": {
        await sendChannelMessageToChild(ctx, tx, cmd);
        break;
      }
      case "queue_enqueue": {
        await enqueueQueueMessage(ctx, tx, cmd);
        break;
      }
      case "topic_publish": {
        const channel = ctx.channels.topic(cmd.topicName);
        await run(
          tx,
          nataliaDb(ctx)
            .with("inserted", (qb) =>
              qb
                .insertInto("topic_records")
                .values({
                  topic_name: cmd.topicName,
                  created_at: now,
                  record: jsonb(cmd.record),
                  metadata: jsonb(cmd.metadata),
                })
                .returning("id"),
            )
            .selectFrom("inserted")
            .select(
              sql<void>`pg_notify(${channel}::text, 'published'::text)`.as(
                "notified",
              ),
            ),
        );
        break;
      }
      case "schedule_create": {
        await deps.createSchedule(tx, {
          scheduleName: cmd.scheduleName,
          idempotencyKey: cmd.idempotencyKey,
          params: cmd.params,
          metadata: cmd.metadata,
          expression: cmd.expression,
          timezone: cmd.timezone,
          nextTickAt: cmd.nextTickAt,
        });
        break;
      }
      case "schedule_pause": {
        await deps.pauseSchedule(tx, cmd.scheduleName, cmd.idempotencyKey);
        break;
      }
      case "schedule_resume": {
        await deps.resumeSchedule(
          tx,
          cmd.scheduleName,
          cmd.idempotencyKey,
          cmd.nextTickAt,
        );
        break;
      }
      case "schedule_delete": {
        await deps.deleteSchedule(tx, cmd.scheduleName, cmd.idempotencyKey);
        break;
      }
    }
  }

  return startedExternalIds;
}
