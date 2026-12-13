// Regression tests — where-scope typing of branded ids and object columns,
// and `asc` / `desc` in the `sort` option.

import { z } from "zod";
import { asc, desc, eq, in_, isMissing, isNull } from "../search";
import { defineStep, defineWorkflow } from "../workflow";
import type { FieldRef, SortKey, WorkflowId } from "../types";
import { createTestWorkflowClient } from "./test-client";
import type { Assert, IsEqual } from "./type-assertions";
import { orderIdIdentity } from "./test-identity";

const charge = defineStep({
  name: "scopeTypingCharge",
  args: z.object({ customer: z.string() }),
  result: z.object({ chargeId: z.string() }),
  async execute() {
    return { chargeId: "ch" };
  },
  compensation: {
    result: z.object({ releaseId: z.string() }),
    async undo() {
      return { releaseId: "rel" };
    },
  },
});

const scopeTypingWorkflow = defineWorkflow({
  name: "scopeTypingWorkflow",
  args: z.object({ orderId: z.string(), amount: z.number() }),
  metadata: z.object({ region: z.string() }).optional(),
  result: z.object({ total: z.number(), paid: z.boolean() }),
  identity: orderIdIdentity,
  steps: { charge },
  async execute() {
    return { total: 1, paid: true };
  },
});

const client = createTestWorkflowClient({ scopeTypingWorkflow });
const workflows = client.workflows.scopeTypingWorkflow;
declare const someId: WorkflowId;

async function _scopeTyping() {
  // A branded id is one field, compared with ids.
  await workflows.find((w) => {
    type _IdRef = Assert<IsEqual<typeof w.id, FieldRef<WorkflowId>>>;
    return eq(w.id, someId);
  });
  await workflows.find((w) => in_(w.id, [someId]));
  // @ts-expect-error a branded id compares with an id, not a number
  await workflows.find((w) => eq(w.id, 5));

  // Null checks accept object columns.
  await workflows.find((w) => isNull(w.result));
  await workflows.find((w) => isNull(w.error));
  await workflows.find((w) => isMissing(w.metadata));
  // @ts-expect-error `args` is never null
  await workflows.find((w) => isNull(w.args));

  // `sort` takes asc / desc entries from the row's scope.
  await workflows.find({ sort: (w) => [desc(w.createdAt), asc(w.args.amount)] });
  await workflows.find((w) => eq(w.args.orderId, "o-1"), {
    sort: (w) => [asc(w.result.total)],
  });
  // @ts-expect-error booleans are not sortable
  await workflows.find({ sort: (w) => [asc(w.result.paid)] });
  // @ts-expect-error objects are not sortable
  await workflows.find({ sort: (w) => [asc(w.args)] });
  await workflows.count((w) => {
    const entry = desc(w.createdAt);
    type _Entry = Assert<IsEqual<typeof entry, SortKey<"desc">>>;
    void entry;
    return true;
  });

  // Compensation queries sort by path and by asc / desc; the step's
  // definition inside `CompensationId` is not walked as a path.
  const handle = workflows.get({ orderId: "o-1" });
  await handle.compensations.steps.charge.find({
    sort: [{ path: "createdAt", direction: "desc" }],
  });
  await handle.compensations.steps.charge.find({
    sort: (c) => [desc(c.createdAt), asc(c.id)],
  });
  await handle.compensations.steps.charge.find((c) => isNull(c.result));
}
void _scopeTyping;
