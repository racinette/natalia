import { sql, type QueryCreator } from "kysely";
import type {
  PrimitivePlaneTarget,
  StorageBackend,
  TryPopChannelAndCommitInput,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
} from "natalia/driver";
import type { ChannelSendResult } from "natalia";
import { decodeJsonbValue, toDate } from "./codec";
import type { BackendContext } from "./context";
import type { PostgresEventHub } from "./event-hub";
import { jsonb, notify, now, run, timestamptz } from "./kysely";
import {
  enrichStartExternalEvents,
  eventColumns,
  eventRows,
} from "./outbound-commands";
import { nataliaDb, type NataliaDatabase, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { wakeWorkflow } from "./workflow-wake";

/** Operations of other backend parts that the instance I/O plane relies on. */
export interface PrimitiveDeps {
  resolveWorkflowId(
    exec: SqlExecutor,
    definitionName: string,
    ref: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<string | null>;
  insertWorkflowEvents(
    tx: SqlExecutor,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void>;
  executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<string[]>;
  hasWatchRelevantEvents(newEvents: readonly WorkflowNewEventInput[]): boolean;
}

type PrimitiveMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "sendChannelMessage"
  | "readStreamOffset"
  | "checkEventSet"
  | "getAttributeSnapshot"
  | "subscribePrimitiveWatch"
  | "subscribeWorkflowChannel"
  | "tryPopChannelAndCommitBatch"
>;

type ResolvedPrimitiveTarget =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly isTerminal: boolean;
      readonly instanceId: string;
      /** The live root workflow to wake, when the instance still has one. */
      readonly rootWorkflowId: string | null;
      readonly rootDefinitionName: string;
      readonly attributes: Record<string, unknown>;
      readonly events: Record<string, boolean>;
    };

function instanceState(row: { attributes: unknown; events: unknown }) {
  return {
    attributes: (row.attributes as Record<string, unknown> | null) ?? {},
    events: (row.events as Record<string, boolean> | null) ?? {},
  };
}

/**
 * Locate the workflow, child workflow or compensation block a primitive
 * operation addresses, in `workflows_live` first and `workflows_archive` second.
 */
async function resolvePrimitiveTarget<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: Pick<PrimitiveDeps, "resolveWorkflowId">,
  exec: SqlExecutor,
  target: PrimitivePlaneTarget,
): Promise<ResolvedPrimitiveTarget> {
  const db = nataliaDb(ctx);

  if (target.kind === "workflow") {
    const [column, value] = target.id
      ? (["id", target.id] as const)
      : (["idempotency_key", target.idempotencyKey ?? ""] as const);

    const res = await run(
      exec,
      db
        .with("live_row", (qb) =>
          qb
            .selectFrom("workflows_live")
            .select([
              sql<boolean>`true`.as("is_live"),
              "id",
              "attributes",
              "events",
            ])
            .where("kind", "=", "workflow")
            .where("definition_name", "=", target.definitionName)
            .where(column, "=", value)
            .limit(1),
        )
        .with("archive_row", (qb) =>
          qb
            .selectFrom("workflows_archive")
            .select([
              sql<boolean>`false`.as("is_live"),
              "id",
              "attributes",
              "events",
            ])
            .where("kind", "=", "workflow")
            .where("definition_name", "=", target.definitionName)
            .where(column, "=", value)
            .where((eb) =>
              eb.not(
                eb.exists(eb.selectFrom("live_row").select(eb.lit(1).as("one"))),
              ),
            )
            .orderBy("finished_at", "desc")
            .limit(1),
        )
        .selectFrom("live_row")
        .selectAll()
        .unionAll((eb) => eb.selectFrom("archive_row").selectAll()),
    );
    const row = res.rows[0];
    if (!row) return { found: false };
    return {
      found: true,
      isTerminal: !row.is_live,
      instanceId: row.id,
      rootWorkflowId: row.id,
      rootDefinitionName: target.definitionName,
      ...instanceState(row),
    };
  }

  if (target.kind === "child") {
    const filterByParent =
      target.childSlot !== "" &&
      (target.parentId !== undefined ||
        target.parentIdempotencyKey !== undefined);

    let parentId: string | null = null;
    if (filterByParent) {
      parentId = await deps.resolveWorkflowId(
        exec,
        target.parentDefinitionName,
        {
          workflowId: target.parentId,
          idempotencyKey: target.parentIdempotencyKey,
        },
      );
      if (!parentId) return { found: false };
    }

    let liveQuery = db
      .selectFrom("workflows_live")
      .select([
        "id",
        "root_id",
        "root_definition_name",
        "status",
        "attributes",
        "events",
      ])
      .where("id", "=", target.childId)
      .where("kind", "=", "child");
    let archiveQuery = db
      .selectFrom("workflows_archive")
      .select(["id", "root_definition_name", "attributes", "events"])
      .where("id", "=", target.childId)
      .where("kind", "=", "child");
    if (parentId !== null) {
      liveQuery = liveQuery
        .where("parent_id", "=", parentId)
        .where("parent_is_comp", "=", target.parentIsComp)
        .where("child_slot", "=", target.childSlot);
      archiveQuery = archiveQuery
        .where("parent_id", "=", parentId)
        .where("parent_is_comp", "=", target.parentIsComp)
        .where("child_slot", "=", target.childSlot);
    }

    const live = await run(exec, liveQuery.limit(1));
    if (live.rows[0]) {
      const row = live.rows[0];
      const isTerminal =
        row.status === "completed" ||
        row.status === "failed" ||
        row.status === "terminated";
      return {
        found: true,
        isTerminal,
        instanceId: row.id,
        rootWorkflowId: isTerminal ? null : row.root_id,
        rootDefinitionName: row.root_definition_name,
        ...instanceState(row),
      };
    }

    const archive = await run(
      exec,
      archiveQuery.orderBy("finished_at", "desc").limit(1),
    );
    if (archive.rows[0]) {
      const row = archive.rows[0];
      return {
        found: true,
        isTerminal: true,
        instanceId: row.id,
        rootWorkflowId: null,
        rootDefinitionName: row.root_definition_name,
        ...instanceState(row),
      };
    }

    return { found: false };
  }

  // `kind === "comp"`
  const live = await run(
    exec,
    db
      .selectFrom("workflows_live")
      .select([
        "id",
        "root_id",
        "root_definition_name",
        "status",
        "attributes",
        "events",
      ])
      .where("id", "=", target.compId)
      .where("kind", "=", "step_compensation")
      .limit(1),
  );
  if (live.rows[0]) {
    const row = live.rows[0];
    return {
      found: true,
      isTerminal: row.status === "completed" || row.status === "skipped",
      instanceId: row.id,
      rootWorkflowId: row.root_id,
      rootDefinitionName: row.root_definition_name,
      ...instanceState(row),
    };
  }

  const archive = await run(
    exec,
    db
      .selectFrom("workflows_archive")
      .select(["id", "root_id", "root_definition_name", "attributes", "events"])
      .where("id", "=", target.compId)
      .where("kind", "=", "step_compensation")
      .orderBy("finished_at", "desc")
      .limit(1),
  );
  if (archive.rows[0]) {
    const row = archive.rows[0];
    return {
      found: true,
      isTerminal: true,
      instanceId: row.id,
      rootWorkflowId: row.root_id,
      rootDefinitionName: row.root_definition_name,
      ...instanceState(row),
    };
  }

  return { found: false };
}

/**
 * Append `payload` to a channel of the target instance on `exec`, wake its
 * root workflow if that is passivated, and notify channel listeners.
 */
export async function sendChannelMessage<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: Pick<PrimitiveDeps, "resolveWorkflowId">,
  exec: SqlExecutor,
  target: PrimitivePlaneTarget,
  channel: string,
  payload: unknown,
): Promise<ChannelSendResult> {
  const db = nataliaDb(ctx);

  // Fast single-statement CTE for root workflow targets: locks live row
  // `FOR KEY SHARE` (never blocking normal progress updates and safely
  // yielding 0 rows if archived concurrently), inserts the channel message
  // and deduped wake inbox entry, and emits both notifications atomically.
  if (target.kind === "workflow") {
    const [column, value] = target.id
      ? (["id", target.id] as const)
      : (["idempotency_key", target.idempotencyKey ?? ""] as const);
    const enginePrefix = `ch:${target.definitionName}:`;
    const msgChannel = ctx.channels.workflowChannelMessage;

    const res = await run(
      exec,
      db
        .with("live_row", (qb) =>
          qb
            .selectFrom("workflows_live")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", target.definitionName)
            .where(column, "=", value)
            .limit(1)
            .forKeyShare(),
        )
        .with("archive_row", (qb) =>
          qb
            .selectFrom("workflows_archive")
            .select("id")
            .where("kind", "=", "workflow")
            .where("definition_name", "=", target.definitionName)
            .where(column, "=", value)
            .where((eb) =>
              eb.not(
                eb.exists(eb.selectFrom("live_row").select(eb.lit(1).as("one"))),
              ),
            )
            .orderBy("finished_at", "desc")
            .limit(1),
        )
        .with("ins_msg", (qb) =>
          qb
            .insertInto("workflow_channels_live")
            .columns(["created_at", "root_id", "target_id", "channel", "payload"])
            .expression((eb) =>
              eb
                .selectFrom("live_row")
                .select([
                  now.as("created_at"),
                  "id as root_id",
                  "id as target_id",
                  eb.cast<string>(eb.val(channel), "text").as("channel"),
                  jsonb(payload).as("payload"),
                ]),
            ),
        )
        .with("ins_wake", (qb) =>
          qb
            .insertInto("workflow_inbox")
            .columns(["workflow_id", "kind"])
            .expression((eb) =>
              eb
                .selectFrom("live_row as l")
                .select(["l.id", eb.cast<string>(eb.val("wake"), "text").as("kind")])
                .where((wb) =>
                  wb.not(
                    wb.exists(
                      wb
                        .selectFrom("workflow_inbox as i")
                        .select(wb.lit(1).as("one"))
                        .whereRef("i.workflow_id", "=", "l.id")
                        .where("i.kind", "=", "wake"),
                    ),
                  ),
                ),
            ),
        )
        .with("target_row", (qb) =>
          qb
            .selectFrom("live_row")
            .select(["id", sql<boolean>`true`.as("is_live")])
            .unionAll(
              qb
                .selectFrom("archive_row")
                .select(["id", sql<boolean>`false`.as("is_live")]),
            ),
        )
        .selectFrom("target_row")
        .select([
          "id",
          "is_live",
          sql<void>`case when is_live then pg_notify(${ctx.channels.engine}::text, ${enginePrefix}::text || id) end`.as(
            "engine_notified",
          ),
          sql<void>`case when is_live then pg_notify(${msgChannel}::text, id) end`.as(
            "channel_notified",
          ),
        ]),
    );
    if (res.rows[0]) {
      return { ok: true, status: "sent" };
    }

    // If a concurrent archive deleted the live row while `FOR KEY SHARE` waited,
    // `archive_row` above read the pre-commit snapshot. Re-check archive once.
    const racedArchive = await run(
      exec,
      db
        .selectFrom("workflows_archive")
        .select("id")
        .where("kind", "=", "workflow")
        .where("definition_name", "=", target.definitionName)
        .where(column, "=", value)
        .orderBy("finished_at", "desc")
        .limit(1),
    );
    if (racedArchive.rows[0]) {
      return { ok: true, status: "sent" };
    }
    return { ok: false, status: "not_found" };
  }

  const resolved = await resolvePrimitiveTarget(ctx, deps, exec, target);
  if (!resolved.found) {
    return { ok: false, status: "not_found" };
  }

  // A terminal instance accepts the send as a no-op; nothing will read it.
  if (resolved.isTerminal || !resolved.rootWorkflowId) {
    return { ok: true, status: "sent" };
  }

  const inserted = await run(
    exec,
    db
      .insertInto("workflow_channels_live")
      .columns(["created_at", "root_id", "target_id", "channel", "payload"])
      .expression((eb) =>
        eb
          .selectFrom("workflows_live")
          .select([
            now.as("created_at"),
            "id as root_id",
            eb.cast<string>(eb.val(resolved.instanceId), "text").as("target_id"),
            eb.cast<string>(eb.val(channel), "text").as("channel"),
            jsonb(payload).as("payload"),
          ])
          .where("id", "=", resolved.rootWorkflowId!)
          .where("kind", "=", "workflow")
          .forKeyShare(),
      ),
  );
  if (inserted.rowCount === 0) {
    // Root archived concurrently: terminal send is a no-op.
    return { ok: true, status: "sent" };
  }

  // A root workflow running in memory is woken by the channel notification
  // below; a passivated one has to be made claimable again.
  await wakeWorkflow(ctx, exec, resolved.rootWorkflowId);
  await notify(
    exec,
    ctx.channels.engine,
    `ch:${resolved.rootDefinitionName}:${resolved.rootWorkflowId}`,
  );
  await notify(exec, ctx.channels.workflowChannelMessage, resolved.instanceId);

  return { ok: true, status: "sent" };
}

/**
 * Commit the post-pop state in one CTE statement: root lease update, instance
 * state update, appended events, optional halt resolution, and optional watch
 * notification.
 */
async function commitPopBatch<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  db: NataliaDb,
  input: TryPopChannelAndCommitInput,
  ids: {
    readonly rootWorkflowId: string;
    readonly instanceId: string;
  },
  newLastSeq: number,
  rootLease: {
    readonly lease_owner: string | null;
    readonly wake_at?: Date | null;
  },
  finalEvents: readonly WorkflowNewEventInput[],
  resolveHalts: boolean,
  notifyWatch: boolean,
): Promise<void> {
  const state = {
    last_seq: newLastSeq,
    attributes: jsonb(input.attributes),
    events: jsonb(input.events),
    patches: jsonb(input.patches),
  };
  const leaseSet = {
    lease_owner: rootLease.lease_owner,
    ...(rootLease.wake_at !== undefined
      ? { wake_at: timestamptz(rootLease.wake_at) }
      : {}),
  };

  type PopUpdatedDb = NataliaDatabase & { updated: { id: string } };
  let q: QueryCreator<PopUpdatedDb>;
  if (input.target.kind === "workflow") {
    q = db.with("updated", (qb) =>
      qb
        .updateTable("workflows_live")
        .set({ ...state, ...leaseSet })
        .where("id", "=", ids.rootWorkflowId)
        .returning("id"),
    ) as unknown as QueryCreator<PopUpdatedDb>;
  } else {
    q = db
      .with("updated_root", (qb) =>
        qb
          .updateTable("workflows_live")
          .set(leaseSet)
          .where("id", "=", ids.rootWorkflowId)
          .returning("id"),
      )
      .with("updated", (qb) =>
        qb
          .updateTable("workflows_live")
          .set(state)
          .where("id", "=", ids.instanceId)
          .returning("id"),
      ) as unknown as QueryCreator<PopUpdatedDb>;
  }

  if (finalEvents.length > 0) {
    q = q.with("appended", (qb) =>
      qb
        .insertInto("workflow_events_live")
        .columns(["workflow_id", "created_at", "seq", "kind", "slot", "payload"])
        .expression((eb) =>
          eb
            .selectFrom(["updated", eventRows(finalEvents)])
            .select([
              eb.cast<string>(eb.val(ids.instanceId), "text").as("workflow_id"),
              ...eventColumns,
            ]),
        ),
    ) as unknown as typeof q;
  }

  if (resolveHalts) {
    q = q.with("resolved", (qb) =>
      qb
        .updateTable("workflow_halts_live")
        .set({ status: "resolved", updated_at: now })
        .where("workflow_id", "=", ids.instanceId)
        .where("comp_id", "is", null)
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            eb("after_step_id", "is", null),
            eb("after_step_id", "<", newLastSeq),
          ]),
        ),
    ) as unknown as typeof q;
  }

  await run(
    tx,
    q
      .selectFrom("updated")
      .select("id")
      .$if(notifyWatch, (qb) =>
        qb.select(
          sql<void>`pg_notify(${ctx.channels.workflowWatch}::text, ${ids.instanceId}::text)`.as(
            "notified",
          ),
        ),
      ),
  );
}

/** Channels, streams, events and attributes of workflow instances. */
export function primitiveMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: PrimitiveDeps,
  events: PostgresEventHub,
): PrimitiveMethods<TRaw> {
  return {
    async sendChannelMessage(raw, target, channel, payload) {
      return sendChannelMessage(
        ctx,
        deps,
        ctx.execFor(raw),
        target,
        channel,
        payload,
      );
    },

    /** Read the stream record at `offset`, from live history or the archive. */
    async readStreamOffset(raw, target, streamName, offset) {
      const exec = ctx.readFor(raw);
      const resolved = await resolvePrimitiveTarget(ctx, deps, exec, target);
      if (!resolved.found) {
        return { ok: false, status: "not_found" };
      }

      const db = nataliaDb(ctx);
      const atOffset = sql<boolean>`(${sql.ref("payload")}->>'offset')::int = ${offset}::int`;
      let written = await run(
        exec,
        db
          .selectFrom("workflow_events_live")
          .select("payload")
          .where("workflow_id", "=", resolved.instanceId)
          .where("kind", "=", "stream_written")
          .where("slot", "=", streamName)
          .where(atOffset)
          .limit(1),
      );
      if (!written.rows[0]) {
        written = await run(
          exec,
          db
            .selectFrom("workflow_events_archive")
            .select("payload")
            .where("workflow_id", "=", resolved.instanceId)
            .where("kind", "=", "stream_written")
            .where("slot", "=", streamName)
            .where(atOffset)
            .limit(1),
        );
      }

      if (written.rows[0]) {
        const p =
          (written.rows[0].payload as Record<string, unknown> | null) ?? {};
        const data = p.isUndefined === true ? undefined : p.data;
        return { ok: true, status: "read", data, offset };
      }

      if (resolved.isTerminal) {
        return { ok: false, status: "never" };
      }
      return { ok: false, status: "not_set", instanceId: resolved.instanceId };
    },

    async checkEventSet(raw, target, eventName) {
      const resolved = await resolvePrimitiveTarget(
        ctx,
        deps,
        ctx.readFor(raw),
        target,
      );
      if (!resolved.found) {
        return { ok: false, status: "not_found" };
      }

      if (resolved.events[eventName] === true) {
        return { ok: true, status: "set" };
      }
      if (resolved.isTerminal) {
        return { ok: false, status: "never" };
      }
      return { ok: false, status: "not_set", instanceId: resolved.instanceId };
    },

    /** The attribute's current value, if it is newer than `afterVersion`. */
    async getAttributeSnapshot(raw, target, attrName, afterVersion) {
      const resolved = await resolvePrimitiveTarget(
        ctx,
        deps,
        ctx.readFor(raw),
        target,
      );
      if (!resolved.found) {
        return { ok: false, status: "not_found" };
      }

      const entry = resolved.attributes[attrName] as
        | {
            readonly version?: number;
            readonly value?: unknown;
            readonly isUndefined?: boolean;
          }
        | undefined;

      if (entry && typeof entry === "object" && typeof entry.version === "number") {
        if (afterVersion === undefined || entry.version > afterVersion) {
          return {
            ok: true,
            status: "ok",
            value: entry.isUndefined === true ? undefined : entry.value,
            version: entry.version,
          };
        }
      }

      if (resolved.isTerminal) {
        return { ok: false, status: "never" };
      }
      return { ok: false, status: "not_set", instanceId: resolved.instanceId };
    },

    subscribePrimitiveWatch(_rootDefinitionName, targetId, callback) {
      return events.subscribeTarget(
        ctx.channels.workflowWatch,
        targetId,
        callback,
      );
    },

    subscribeWorkflowChannel(_rootDefinitionName, instanceId, callback) {
      return events.subscribeTarget(
        ctx.channels.workflowChannelMessage,
        instanceId,
        callback,
      );
    },

    /**
     * Under the root workflow's lease, consume the oldest pending message on
     * any of `input.channels` and commit the instance's batch with it. With no
     * message waiting, commit the batch alone and optionally park the root.
     */
    async tryPopChannelAndCommitBatch(input) {
      const { target } = input;
      const rootWorkflowId =
        target.kind === "workflow" ? target.workflowId : target.rootWorkflowId;
      const rootExpectedLeaseEpoch =
        target.kind === "workflow"
          ? target.expectedLeaseEpoch
          : target.rootExpectedLeaseEpoch;
      const instanceId =
        target.kind === "workflow"
          ? target.workflowId
          : target.kind === "child"
            ? target.childId
            : target.compId;

      const db = nataliaDb(ctx);
      const ids = { rootWorkflowId, instanceId };

      return ctx.transport.transaction(async (_raw, tx) => {
        // Statement 1: fence & lock the root row, read database now(), and
        // atomically pop the oldest matching channel message (if any).
        let atMs: number;
        let msgRow:
          | {
              readonly channel: string;
              readonly payload: unknown;
              readonly payload_is_null: boolean;
            }
          | undefined;

        if (input.channels.length === 0) {
          const fenced = await run(
            tx,
            db
              .selectFrom("workflows_live")
              .select(["id", now.as("db_now")])
              .where("id", "=", rootWorkflowId)
              .where("kind", "=", "workflow")
              .where("lease_epoch", "=", rootExpectedLeaseEpoch)
              .where("lease_owner", "is not", null)
              .forUpdate(),
          );
          if (!fenced.rows[0]) return { fenced: true };
          atMs = toDate(fenced.rows[0].db_now).getTime();
        } else {
          const popRes = await run(
            tx,
            db
              .with("fenced", (qb) =>
                qb
                  .selectFrom("workflows_live")
                  .select(["id", now.as("db_now")])
                  .where("id", "=", rootWorkflowId)
                  .where("kind", "=", "workflow")
                  .where("lease_epoch", "=", rootExpectedLeaseEpoch)
                  .where("lease_owner", "is not", null)
                  .forUpdate(),
              )
              .with("candidate", (qb) =>
                qb
                  .selectFrom("workflow_channels_live")
                  .select("seq")
                  .where((eb) =>
                    eb.exists(eb.selectFrom("fenced").select("fenced.id")),
                  )
                  .where("target_id", "=", instanceId)
                  .where((eb) =>
                    eb(
                      "channel",
                      "=",
                      eb.fn.any(sql<string[]>`${[...input.channels]}::text[]`),
                    ),
                  )
                  .where("consumed", "=", false)
                  .orderBy("seq", "asc")
                  .limit(1)
                  .forUpdate(),
              )
              .with("popped", (qb) =>
                qb
                  .deleteFrom("workflow_channels_live")
                  .where("seq", "in", (eb) =>
                    eb.selectFrom("candidate").select("seq"),
                  )
                  .returning((eb) => [
                    "seq",
                    "channel",
                    "payload",
                    eb("payload", "is", null).as("payload_is_null"),
                  ]),
              )
              .selectFrom("fenced as f")
              .leftJoin("popped as p", (join) => join.onTrue())
              .select([
                "f.id as fenced_id",
                "f.db_now",
                "p.seq",
                "p.channel",
                "p.payload",
                "p.payload_is_null",
              ]),
          );
          const first = popRes.rows[0];
          if (!first) return { fenced: true };
          atMs = toDate(first.db_now).getTime();
          if (first.seq !== null && first.channel !== null) {
            msgRow = {
              channel: first.channel,
              payload: first.payload,
              payload_is_null: Boolean(first.payload_is_null),
            };
          }
        }

        // Root is already fenced and locked FOR UPDATE above; execute outbound
        // commands before inserting events so `start_external` events carry
        // their `targetWorkflowId`.
        const startedIds = await deps.executeOutboundCommands(
          tx,
          input.outboundCommands,
        );
        const finalEvents: WorkflowNewEventInput[] = [
          ...enrichStartExternalEvents(input.precedingEvents, startedIds),
        ];
        let newLastSeq = input.currentSeq;

        if (msgRow) {
          const payloadIsUndefined = msgRow.payload_is_null;
          const payload = decodeJsonbValue(msgRow.payload, payloadIsUndefined);
          newLastSeq += 1;
          finalEvents.push(
            input.buildConsumedEvent({
              seq: newLastSeq,
              channel: msgRow.channel,
              payload,
              payloadIsUndefined,
              atMs,
            }),
          );

          await commitPopBatch(
            ctx,
            tx,
            db,
            input,
            ids,
            newLastSeq,
            {
              lease_owner: input.leaseOwner,
              ...(target.kind === "workflow" ? { wake_at: null } : {}),
            },
            finalEvents,
            true,
            deps.hasWatchRelevantEvents(finalEvents),
          );

          return {
            fenced: false,
            found: true,
            channel: msgRow.channel,
            payload,
            payloadIsUndefined,
            atMs,
            newLastSeq,
          };
        }

        // No channel message available right now.
        if (input.buildEmptyEvent) {
          newLastSeq += 1;
          finalEvents.push(input.buildEmptyEvent(atMs, newLastSeq));
        }

        const park = input.parkIfEmpty;
        await commitPopBatch(
          ctx,
          tx,
          db,
          input,
          ids,
          newLastSeq,
          {
            lease_owner: park ? null : input.leaseOwner,
            wake_at: park ? park.wakeAt : null,
          },
          finalEvents,
          false,
          deps.hasWatchRelevantEvents(finalEvents),
        );

        return {
          fenced: false,
          found: false,
          parked: park !== undefined,
          atMs,
          newLastSeq,
        };
      });
    },
  };
}
