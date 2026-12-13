import { sql, type Kysely, type RawBuilder } from "kysely";
import type {
  PrimitivePlaneTarget,
  StorageBackend,
  TryPopChannelAndCommitInput,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
} from "natalia/driver";
import type { ChannelSendResult } from "natalia";
import { decodeJsonbValue } from "./codec";
import type { BackendContext } from "./context";
import { databaseNow, jsonb, notify, now, run, secondsFromNow, timestamptz } from "./kysely";
import { workflowDb, type WorkflowTables } from "./schema";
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
    eventsLiveTable: string,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void>;
  executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<void>;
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

/** Walk up the live child chain from `childId` to the root workflow's id. */
async function resolveOwningRootWorkflowIdForChild(
  exec: SqlExecutor,
  db: Kysely<WorkflowTables>,
  childId: string,
): Promise<string | null> {
  const query = db
    .withRecursive("ancestors", (qb) =>
      qb
        .selectFrom("children_live")
        .select(["id", "parent_id"])
        .where("id", "=", childId)
        .unionAll(
          qb
            .selectFrom("children_live as c")
            .innerJoin("ancestors as a", "c.id", "a.parent_id")
            .select(["c.id", "c.parent_id"]),
        ),
    )
    .selectFrom("ancestors as a")
    .select("a.parent_id")
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("children_live as c")
            .select(eb.lit(1).as("one"))
            .whereRef("c.id", "=", "a.parent_id"),
        ),
      ),
    )
    .limit(1);
  const res = await run(exec, query);
  return res.rows[0]?.parent_id ?? null;
}

/**
 * Locate the workflow, child workflow or compensation block a primitive
 * operation addresses, in the live tables first and the archive second.
 */
async function resolvePrimitiveTarget<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: Pick<PrimitiveDeps, "resolveWorkflowId">,
  exec: SqlExecutor,
  target: PrimitivePlaneTarget,
): Promise<ResolvedPrimitiveTarget> {
  if (target.kind === "workflow") {
    const db = workflowDb(ctx, target.definitionName);
    const [column, value] = target.id
      ? (["id", target.id] as const)
      : (["idempotency_key", target.idempotencyKey ?? ""] as const);

    const live = await run(
      exec,
      db
        .selectFrom("live")
        .select(["id", "attributes", "events"])
        .where(column, "=", value)
        .limit(1),
    );
    const archived = live.rows[0]
      ? undefined
      : (
          await run(
            exec,
            db
              .selectFrom("archive")
              .select(["id", "attributes", "events"])
              .where(column, "=", value)
              .orderBy("finished_at", "desc")
              .limit(1),
          )
        ).rows[0];
    const row = live.rows[0] ?? archived;
    if (!row) return { found: false };
    return {
      found: true,
      isTerminal: archived !== undefined,
      instanceId: row.id,
      rootWorkflowId: row.id,
      rootDefinitionName: target.definitionName,
      ...instanceState(row),
    };
  }

  if (target.kind === "child") {
    const db = workflowDb(ctx, target.parentDefinitionName);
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
      .selectFrom("children_live")
      .select(["id", "status", "attributes", "events"])
      .where("id", "=", target.childId);
    let archiveQuery = db
      .selectFrom("children_archive")
      .select(["id", "attributes", "events"])
      .where("id", "=", target.childId);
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
        rootWorkflowId: isTerminal
          ? null
          : await resolveOwningRootWorkflowIdForChild(exec, db, row.id),
        rootDefinitionName: target.parentDefinitionName,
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
        rootDefinitionName: target.parentDefinitionName,
        ...instanceState(row),
      };
    }

    return { found: false };
  }

  // `kind === "comp"`
  const db = workflowDb(ctx, target.workflowDefinitionName);
  const live = await run(
    exec,
    db
      .selectFrom("comp_live")
      .select(["id", "workflow_id", "status", "attributes", "events"])
      .where("id", "=", target.compId)
      .limit(1),
  );
  if (live.rows[0]) {
    const row = live.rows[0];
    return {
      found: true,
      isTerminal: row.status === "completed" || row.status === "skipped",
      instanceId: row.id,
      rootWorkflowId: row.workflow_id,
      rootDefinitionName: target.workflowDefinitionName,
      ...instanceState(row),
    };
  }

  const archive = await run(
    exec,
    db
      .selectFrom("comp_archive")
      .select(["id", "workflow_id", "attributes", "events"])
      .where("id", "=", target.compId)
      .orderBy("finished_at", "desc")
      .limit(1),
  );
  if (archive.rows[0]) {
    const row = archive.rows[0];
    return {
      found: true,
      isTerminal: true,
      instanceId: row.id,
      rootWorkflowId: row.workflow_id,
      rootDefinitionName: target.workflowDefinitionName,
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
  const resolved = await resolvePrimitiveTarget(ctx, deps, exec, target);
  if (!resolved.found) {
    return { ok: false, status: "not_found" };
  }

  // A terminal instance accepts the send as a no-op; nothing will read it.
  if (resolved.isTerminal) {
    return { ok: true, status: "sent" };
  }

  const db = workflowDb(ctx, resolved.rootDefinitionName);
  await run(
    exec,
    db.insertInto("channels_live").values({
      created_at: now,
      target_id: resolved.instanceId,
      channel,
      payload: jsonb(payload),
    }),
  );

  if (resolved.rootWorkflowId) {
    // A root workflow running in memory is woken by the channel notification
    // below; a passivated one has to be made claimable again.
    await wakeWorkflow(
      ctx,
      exec,
      resolved.rootDefinitionName,
      resolved.rootWorkflowId,
    );
    await notify(
      exec,
      ctx.channels.engine,
      `ch:${resolved.rootDefinitionName}:${resolved.rootWorkflowId}`,
    );
  }

  await notify(
    exec,
    ctx.channels.workflowChannelMessage(resolved.rootDefinitionName),
    resolved.instanceId,
  );

  return { ok: true, status: "sent" };
}

/**
 * Persist the outcome of a channel pop: the root workflow's lease (and
 * `wake_at`, when `rootLease` carries one) plus the replay state of the
 * instance that popped, which is the root row itself for a workflow target.
 */
async function writePopState(
  tx: SqlExecutor,
  db: Kysely<WorkflowTables>,
  input: TryPopChannelAndCommitInput,
  ids: { readonly rootWorkflowId: string; readonly instanceId: string },
  newLastSeq: number,
  rootLease: {
    readonly lease_owner: string | null;
    readonly lease_expires_at: RawBuilder<Date | null>;
    readonly wake_at?: string | null;
  },
): Promise<void> {
  const state = {
    last_seq: newLastSeq,
    attributes: jsonb(input.attributes),
    events: jsonb(input.events),
    patches: jsonb(input.patches),
  };

  if (input.target.kind === "workflow") {
    await run(
      tx,
      db
        .updateTable("live")
        .set({ ...state, ...rootLease })
        .where("id", "=", ids.rootWorkflowId),
    );
    return;
  }

  await run(
    tx,
    db.updateTable("live").set(rootLease).where("id", "=", ids.rootWorkflowId),
  );
  await run(
    tx,
    input.target.kind === "child"
      ? db.updateTable("children_live").set(state).where("id", "=", ids.instanceId)
      : db.updateTable("comp_live").set(state).where("id", "=", ids.instanceId),
  );
}

/** Channels, streams, events and attributes of workflow instances. */
export function primitiveMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: PrimitiveDeps,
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
      const exec = ctx.execFor(raw);
      const resolved = await resolvePrimitiveTarget(ctx, deps, exec, target);
      if (!resolved.found) {
        return { ok: false, status: "not_found" };
      }

      const db = workflowDb(ctx, resolved.rootDefinitionName);
      const atOffset = sql<boolean>`(${sql.ref("payload")}->>'offset')::int = ${offset}::int`;
      let written = await run(
        exec,
        db
          .selectFrom("events_live")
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
            .selectFrom("events_archive")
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
      return { ok: false, status: "not_set" };
    },

    async checkEventSet(raw, target, eventName) {
      const resolved = await resolvePrimitiveTarget(
        ctx,
        deps,
        ctx.execFor(raw),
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
      return { ok: false, status: "not_set" };
    },

    /** The attribute's current value, if it is newer than `afterVersion`. */
    async getAttributeSnapshot(raw, target, attrName, afterVersion) {
      const resolved = await resolvePrimitiveTarget(
        ctx,
        deps,
        ctx.execFor(raw),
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
      return { ok: false, status: "not_set" };
    },

    async subscribePrimitiveWatch(rootDefinitionName, callback) {
      return ctx.transport.listen(
        ctx.channels.workflowWatch(rootDefinitionName),
        callback,
      );
    },

    async subscribeWorkflowChannel(rootDefinitionName, callback) {
      return ctx.transport.listen(
        ctx.channels.workflowChannelMessage(rootDefinitionName),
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
      const rootDefName =
        target.kind === "workflow"
          ? target.definitionName
          : target.rootDefinitionName;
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

      const db = workflowDb(ctx, rootDefName);
      const eventsLiveTable =
        ctx.naming.workflowTableNames(rootDefName).eventsLive;
      const ids = { rootWorkflowId, instanceId };

      return ctx.transport.transaction(async (_raw, tx) => {
        // Lock the root workflow and fence on its lease before anything else.
        const fenced = await run(
          tx,
          db
            .selectFrom("live")
            .select("id")
            .where("id", "=", rootWorkflowId)
            .where("lease_epoch", "=", rootExpectedLeaseEpoch)
            .where("lease_owner", "is not", null)
            .forUpdate(),
        );
        if (fenced.rowCount === 0) {
          return { fenced: true };
        }

        const msgRow =
          input.channels.length > 0
            ? (
                await run(
                  tx,
                  db
                    .selectFrom("channels_live")
                    .select((eb) => [
                      "seq",
                      "channel",
                      "payload",
                      eb("payload", "is", null).as("payload_is_null"),
                    ])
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
              ).rows[0]
            : undefined;

        // Event times come from the database clock, as every other stamp does.
        const atMs = (await databaseNow(tx)).getTime();
        const finalEvents: WorkflowNewEventInput[] = [...input.precedingEvents];
        let newLastSeq = input.currentSeq;

        const leaseExpiresAt =
          input.leaseOwner !== null && input.leaseSeconds !== null
            ? secondsFromNow(input.leaseSeconds)
            : timestamptz(null);

        if (msgRow) {
          await run(
            tx,
            db.deleteFrom("channels_live").where("seq", "=", msgRow.seq),
          );
          const payloadIsUndefined = Boolean(msgRow.payload_is_null);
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

          // Only a root workflow's own pop clears its wake time.
          await writePopState(tx, db, input, ids, newLastSeq, {
            lease_owner: input.leaseOwner,
            lease_expires_at: leaseExpiresAt,
            ...(target.kind === "workflow" ? { wake_at: null } : {}),
          });

          await deps.insertWorkflowEvents(
            tx,
            eventsLiveTable,
            instanceId,
            finalEvents,
          );
          await deps.executeOutboundCommands(tx, input.outboundCommands);

          await run(
            tx,
            db
              .updateTable("halts_live")
              .set({ status: "resolved", updated_at: now })
              .where("workflow_id", "=", instanceId)
              .where("comp_id", "is", null)
              .where("status", "=", "pending")
              .where((eb) =>
                eb.or([
                  eb("after_step_id", "is", null),
                  eb("after_step_id", "<", newLastSeq),
                ]),
              ),
          );

          if (deps.hasWatchRelevantEvents(finalEvents)) {
            await notify(
              tx,
              ctx.channels.workflowWatch(rootDefName),
              instanceId,
            );
          }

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
        await writePopState(tx, db, input, ids, newLastSeq, {
          lease_owner: park ? null : input.leaseOwner,
          lease_expires_at: park ? timestamptz(null) : leaseExpiresAt,
          wake_at: park ? park.wakeAt.toISOString() : null,
        });

        await deps.insertWorkflowEvents(
          tx,
          eventsLiveTable,
          instanceId,
          finalEvents,
        );
        await deps.executeOutboundCommands(tx, input.outboundCommands);

        if (deps.hasWatchRelevantEvents(finalEvents)) {
          await notify(tx, ctx.channels.workflowWatch(rootDefName), instanceId);
        }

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
